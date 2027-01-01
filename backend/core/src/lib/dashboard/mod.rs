//! The dashboard's API. Only the dashboard's server calls it, with a shared token, and says which
//! user it's for. What that user may do is checked here.

mod cases;
mod live;
mod settings;
mod views;

pub use live::Counts;

use std::{
    collections::{HashMap, HashSet},
    sync::{Arc, LazyLock, Mutex},
    time::Duration,
};

use diesel::{ExpressionMethods, OptionalExtension, QueryDsl};
use diesel_async::RunQueryDsl;
use futures_util::future::join_all;
use hyper::{Method, Request, StatusCode, body::Incoming, header::AUTHORIZATION};
use jiff::Timestamp;
use redis::FromRedisValue;
use regex_automata::meta::Regex;
use repaint_config::guild::{Access, Dashboard, Member as Person};
use repaint_database::tables::age_confirmation;
use repaint_responses::{Kind, Object, Rendered};
use repaint_service::{environment, info};
use reqwest::Url;
use serde::{Deserialize, de::DeserializeOwned};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio::{
    net::TcpListener,
    sync::{Semaphore, watch},
    time::{Instant, timeout_at},
};
use twilight_model::guild::Permissions;

use crate::{
    app::App,
    lib::{
        cache::{Guild, Member},
        detection::redis_failed,
        discord::DiscordError,
        handling::{Failure, Place, Reply},
        http::{self, Answer, BodyError, header, is_same, listen, read_body},
        settings::GuildSettings,
        utils::{Busy, ChannelId, GuildId, Recent, Remembered, UserId, lock},
    },
};

const USER_HEADER: &str = "x-repaint-user";
const DEADLINE_HEADER: &str = "x-repaint-deadline";

const MAX_BODY_BYTES: usize = 512 * 1_024;

/// How long the dashboard waits when it doesn't say, and the longest it may ask for.
const DEFAULT_DEADLINE: i64 = 10_000;
const LONGEST_DEADLINE: i64 = 60_000;

const UNEXPECTED_FAILURE: &str =
    "The bot could not complete this request. Check its permissions and selected channel.";

/// How long developer mode stays on.
const DEVELOPER_MODE: i64 = 4 * 60 * 60_000;

/// How long it's remembered which texts of a case a moderator saw.
const SHOWN_TEXT: i64 = 30 * 60_000;

/// The wording of the age confirmation that counts. Changing it asks everyone again.
const AGE_WORDING: i32 = 1;

pub struct Api {
    port: u16,
    /// A hash of the header that has to come with each request. Without one, nothing is answered.
    token: Option<[u8; 32]>,
    namespace: String,
    /// Servers whose settings are being saved.
    saving: Busy<GuildId>,
    webhooks: settings::Webhooks,
    native_rules: settings::NativeRules,
    people: People,
    /// What the Live page shows.
    pub live: live::Live,
}

impl Api {
    pub fn from_environment() -> Result<Self, String> {
        let token = environment::text("DASHBOARD_API_TOKEN");
        if token
            .as_ref()
            .is_some_and(|token| !(32..=1_024).contains(&token.len()))
        {
            return Err("DASHBOARD_API_TOKEN has to be 32 to 1024 characters long.".to_owned());
        }

        Ok(Self {
            port: http::port("DASHBOARD_API_PORT", 3008)?,
            token: token.map(|token| Sha256::digest(format!("Bearer {token}")).into()),
            namespace: environment::namespace()?,
            saving: Busy::default(),
            webhooks: settings::Webhooks::default(),
            native_rules: settings::native_rules(),
            people: People::default(),
            live: live::Live::new(),
        })
    }
}

/// Answers the dashboard until it's told to stop.
pub async fn serve(app: Arc<App>, mut stopping: watch::Receiver<bool>) -> Result<(), String> {
    let port = app.dashboard.port;
    if app.dashboard.token.is_none() {
        info!("The dashboard can't connect, since DASHBOARD_API_TOKEN isn't set.");
        let _ = stopping.wait_for(|stops| *stops).await;
        return Ok(());
    }

    let listener = listen(port).await?;
    info!("Answering the dashboard on port {port}.");
    serve_on(app, listener, stopping).await;

    Ok(())
}

pub async fn serve_on(app: Arc<App>, listener: TcpListener, stopping: watch::Receiver<bool>) {
    let handle = move |request, _| {
        let app = Arc::clone(&app);
        async move {
            match app.answer_dashboard(request).await {
                Ok(result) => Answer::json(StatusCode::OK, &result),
                Err(refusal) => {
                    let (status, code, message) = app.explain_refusal(refusal);
                    let body = json!({ "code": code, "message": message });
                    let answer = Answer::json(status, &body);
                    match status {
                        StatusCode::PAYLOAD_TOO_LARGE => answer.closing(),
                        _ => answer,
                    }
                }
            }
        }
    };

    http::serve(listener, stopping, handle).await;
}

/// Why a request isn't answered.
enum Refusal {
    /// Something the user is told.
    Rejected(String),
    BadRequest(String),
    Unauthorized,
    NoRoute,
    TooLarge,
    Failed(Failure, Option<GuildId>),
}

impl<Error: Into<Failure>> From<Error> for Refusal {
    fn from(error: Error) -> Self {
        Self::Failed(error.into(), None)
    }
}

fn rejected<Any>(message: impl Into<String>) -> Result<Any, Refusal> {
    Err(Refusal::Rejected(message.into()))
}

fn malformed() -> Refusal {
    Refusal::BadRequest("The request's path or JSON is malformed.".to_owned())
}

type Answered = Result<Value, Refusal>;

/// What the dashboard asks for.
struct Call {
    method: Method,
    segments: Vec<String>,
    input: Value,
    actor: Option<UserId>,
    /// When nobody waits for the answer anymore, in milliseconds since 1970.
    deadline: i64,
}

/// Reads what came with a request.
fn read<Input: DeserializeOwned>(input: &Value) -> Result<Input, Refusal> {
    Input::deserialize(input).map_err(|error| Refusal::BadRequest(error.to_string()))
}

/// Refuses input that the dashboard would never send.
fn ensure(is_fine: bool, name: &str) -> Result<(), Refusal> {
    if is_fine {
        return Ok(());
    }
    Err(Refusal::BadRequest(format!("{name}: Invalid input")))
}

/// Reads an ID in a path.
fn read_id<Id: std::str::FromStr>(text: &str, name: &str) -> Result<Id, Refusal> {
    let is_id = (1..=20).contains(&text.len()) && text.bytes().all(|byte| byte.is_ascii_digit());
    ensure(is_id, name)?;
    text.parse()
        .map_err(|_| Refusal::BadRequest(format!("{name}: Invalid input")))
}

/// Reads a record's ID in a path.
fn read_record(text: &str, name: &str) -> Result<i32, Refusal> {
    let id: i32 = read_id(text, name)?;
    ensure(id > 0, name)?;
    Ok(id)
}

/// What a route takes.
#[derive(Clone, Copy)]
struct Door {
    /// Whether it's for those who can change settings, and not for every moderator.
    needs_settings: bool,
    /// Whether Discord is asked about the member, whatever is remembered.
    is_fresh: bool,
    /// Whether only those who were given access on the dashboard are looked up.
    is_granted_only: bool,
    admits_everyone: bool,
}

const MODERATION: Door = Door {
    needs_settings: false,
    is_fresh: false,
    is_granted_only: false,
    admits_everyone: false,
};
const SETTINGS: Door = Door {
    needs_settings: true,
    ..MODERATION
};

impl Door {
    fn fresh(self) -> Self {
        Self {
            is_fresh: true,
            ..self
        }
    }
}

/// What a user may do in a server.
#[derive(Clone, Copy)]
struct Admission {
    access: Access,
    /// Whether they're here as one of Repaint's developers.
    is_developer: bool,
}

/// A user who was let in, and where.
struct Context {
    app: Arc<App>,
    guild: Arc<Guild>,
    settings: Arc<GuildSettings>,
    actor: UserId,
    admission: Admission,
    deadline: i64,
}

impl Context {
    fn is_late(&self) -> bool {
        self.deadline <= Timestamp::now().as_millisecond()
    }

    /// Gets the user as a member. Developers needn't be one.
    async fn viewer(&self) -> Result<Arc<Member>, Refusal> {
        match self.app.discord.member(self.guild.id, self.actor).await? {
            Some(member) => Ok(member),
            None => rejected("You left this server."),
        }
    }

    /// Gets the user as Discord knows them now, whatever is remembered.
    async fn fresh_viewer(&self) -> Result<Arc<Member>, Refusal> {
        let found = self.app.discord.fresh_member(self.guild.id, self.actor);
        match found.await? {
            Some(member) => Ok(member),
            None => rejected("You left this server."),
        }
    }
}

impl App {
    fn explain_refusal(&self, refusal: Refusal) -> (StatusCode, &'static str, String) {
        match refusal {
            Refusal::Rejected(message) => (StatusCode::UNPROCESSABLE_ENTITY, "REJECTED", message),
            Refusal::BadRequest(message) => (StatusCode::BAD_REQUEST, "BAD_REQUEST", message),
            Refusal::Unauthorized => {
                let message = "The dashboard's token is wrong.".to_owned();
                (StatusCode::UNAUTHORIZED, "UNAUTHORIZED", message)
            }
            Refusal::NoRoute => {
                let message = "There's no such route.".to_owned();
                (StatusCode::NOT_FOUND, "NOT_FOUND", message)
            }
            Refusal::TooLarge => {
                let message = "The request is too big.".to_owned();
                (StatusCode::PAYLOAD_TOO_LARGE, "TOO_LARGE", message)
            }
            Refusal::Failed(failure, guild_id) => {
                let place = guild_id.map(Place::server).unwrap_or_default();
                self.report(&failure, "Process a dashboard request.", place);
                let message = UNEXPECTED_FAILURE.to_owned();
                (StatusCode::INTERNAL_SERVER_ERROR, "INTERNAL", message)
            }
        }
    }

    async fn answer_dashboard(self: &Arc<Self>, request: Request<Incoming>) -> Answered {
        let sent = header(&request, AUTHORIZATION.as_str()).unwrap_or_default();
        let sent: [u8; 32] = Sha256::digest(sent).into();
        let is_known = |token: &[u8; 32]| is_same(&sent, token);
        if !self.dashboard.token.as_ref().is_some_and(is_known) {
            return Err(Refusal::Unauthorized);
        }

        let url = Url::parse("http://core")
            .ok()
            .and_then(|core| core.join(&request.uri().to_string()).ok())
            .ok_or_else(malformed)?;
        let segments = url
            .path()
            .split('/')
            .skip(1)
            .map(decode)
            .collect::<Option<Vec<_>>>()
            .ok_or_else(malformed)?;

        let now = Timestamp::now().as_millisecond();
        let deadline = header(&request, DEADLINE_HEADER)
            .and_then(|time| time.parse().ok())
            .unwrap_or(now + DEFAULT_DEADLINE);
        let actor = header(&request, USER_HEADER).and_then(|id| read_id(&id, USER_HEADER).ok());

        let method = request.method().clone();
        let body = if method == Method::GET {
            let input = url.query_pairs().find(|(name, _)| name == "input");
            input.map(|(_, input)| input.into_owned().into_bytes())
        } else {
            let body = read_body(request.into_body(), MAX_BODY_BYTES)
                .await
                .map_err(|error| match error {
                    BodyError::TooLarge => Refusal::TooLarge,
                    BodyError::Broken => malformed(),
                })?;
            Some(body.to_vec())
        };

        let input = match body.filter(|body| !body.is_empty()) {
            Some(body) => serde_json::from_slice(&body).map_err(|_| malformed())?,
            None => json!({}),
        };
        if !input.is_object() {
            let message = "The request must be a JSON object.".to_owned();
            return Err(Refusal::BadRequest(message));
        }

        let call = Call {
            method,
            segments,
            input,
            actor,
            deadline: deadline.min(now + LONGEST_DEADLINE),
        };

        let segments: Vec<&str> = call.segments.iter().map(String::as_str).collect();

        match segments[..] {
            ["guilds"] if call.method == Method::POST => self.known_guilds(&call.input),
            ["guilds", guild_id, ref rest @ ..] => {
                let is_id = (17..=20).contains(&guild_id.len());
                let guild_id = guild_id
                    .parse()
                    .ok()
                    .filter(|_| is_id)
                    .ok_or(Refusal::NoRoute)?;
                let answered = Box::pin(self.answer_for_guild(guild_id, rest, &call)).await;

                answered.map_err(|refusal| match refusal {
                    Refusal::Failed(failure, _) => Refusal::Failed(failure, Some(guild_id)),
                    refusal => refusal,
                })
            }
            ["account", ref rest @ ..] => self.answer_for_account(rest, &call).await,
            _ => Err(Refusal::NoRoute),
        }
    }

    /// Tells which servers Repaint is in.
    fn known_guilds(&self, input: &Value) -> Answered {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Input {
            guild_ids: Vec<GuildId>,
        }
        let Input { guild_ids } = read(input)?;
        ensure(guild_ids.len() <= 250, "guildIds")?;
        let guilds = guild_ids
            .into_iter()
            .filter_map(|id| self.cache.guild(id))
            .map(|guild| json!({ "id": guild.id, "available": !guild.unavailable }));

        Ok(guilds.collect())
    }

    async fn answer_for_account(&self, route: &[&str], call: &Call) -> Answered {
        let actor = call.actor()?;

        match (call.method.as_str(), route) {
            ("GET", ["age-confirmation"]) => {
                let confirmed_at = self.age_confirmation(actor).await?;
                Ok(json!({ "confirmedAt": confirmed_at.map(Timestamp::as_millisecond) }))
            }
            ("DELETE", ["age-confirmation"]) => {
                let mut connection = self.database.get().await?;
                diesel::delete(age_confirmation::table.find(actor.to_string()))
                    .execute(&mut connection)
                    .await?;
                Ok(json!({ "confirmedAt": null }))
            }
            ("GET", ["developer-guilds"]) => {
                if !self.is_developer_mode_on(actor).await? {
                    return Ok(json!([]));
                }

                let ids = self.cache.guild_ids().into_iter();
                let guilds = ids.filter_map(|id| self.cache.guild(id)).map(|guild| {
                    json!({
                        "id": guild.id,
                        "name": guild.name,
                        "icon": guild.icon,
                        "available": !guild.unavailable,
                    })
                });

                Ok(guilds.collect())
            }
            ("POST", ["developer-mode"]) => self.set_developer_mode(actor, &call.input).await,
            _ => Err(Refusal::NoRoute),
        }
    }

    async fn set_developer_mode(&self, actor: UserId, input: &Value) -> Answered {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Input {
            is_on: Option<bool>,
        }
        let is_developer = self.developers.contains(&actor);
        if let Some(is_on) = read::<Input>(input)?.is_on {
            if !is_developer {
                return rejected("Only Repaint's developers can use developer mode.");
            }

            let key = self.developer_key(actor);
            if is_on {
                self.keep_key(&key, "1", DEVELOPER_MODE).await?;
            } else {
                self.ask_redis::<i64>(redis::cmd("DEL").arg(key)).await?;
            }

            let state = if is_on { "on" } else { "off" };
            info!("Developer {actor} turned developer mode {state}.");
        }

        Ok(json!({
            "isDeveloper": is_developer,
            "isOn": self.is_developer_mode_on(actor).await?,
        }))
    }

    async fn is_developer_mode_on(&self, user_id: UserId) -> Result<bool, Failure> {
        if !self.developers.contains(&user_id) {
            return Ok(false);
        }
        self.ask_redis(redis::cmd("EXISTS").arg(self.developer_key(user_id)))
            .await
    }

    fn developer_key(&self, user_id: UserId) -> String {
        format!("{}:developer-mode:{user_id}", self.dashboard.namespace)
    }

    async fn ask_redis<Found: FromRedisValue>(
        &self,
        command: &redis::Cmd,
    ) -> Result<Found, Failure> {
        let asked = command.query_async(&mut self.redis.clone()).await;
        asked.map_err(redis_failed)
    }

    async fn keep_key(&self, key: &str, value: &str, milliseconds: i64) -> Result<(), Failure> {
        let mut command = redis::cmd("SET");
        command.arg(key).arg(value).arg("PX").arg(milliseconds);
        self.ask_redis(&command).await
    }

    /// Gets when a user confirmed they're an adult, if they did.
    async fn age_confirmation(&self, user_id: UserId) -> Result<Option<Timestamp>, Failure> {
        let mut connection = self.database.get().await?;
        let found: Option<(Timestamp, i32)> = age_confirmation::table
            .find(user_id.to_string())
            .select((
                age_confirmation::confirmed_at,
                age_confirmation::wording_version,
            ))
            .first(&mut connection)
            .await
            .optional()?;

        Ok(found.and_then(|(at, wording)| (wording == AGE_WORDING).then_some(at)))
    }

    /// Lets a user into a server as far as they may go.
    async fn enter(
        self: &Arc<Self>,
        guild_id: GuildId,
        call: &Call,
        door: Door,
    ) -> Result<Context, Refusal> {
        let actor = call.actor()?;
        let Some(guild) = self.cache.guild(guild_id) else {
            return rejected("The bot isn't in this server.");
        };
        if guild.unavailable {
            return rejected("This server is temporarily unavailable.");
        }

        let settings = self.settings.guild(guild_id).await?;
        let admission = self
            .admission(&guild, actor, &settings.data.dashboard, door)
            .await?;
        let access = admission.access;
        if !door.admits_everyone {
            if door.needs_settings && !access.settings {
                return rejected("You do not have access to this server's settings.");
            }
            if !door.needs_settings && !access.moderation {
                return rejected("You do not have access to this server's moderation dashboard.");
            }
        }

        let context = Context {
            app: Arc::clone(self),
            guild,
            settings,
            actor,
            admission,
            deadline: call.deadline,
        };
        if context.is_late() {
            return rejected("This dashboard request expired. Reload before retrying.");
        }

        Ok(context)
    }

    async fn admission(
        &self,
        guild: &Guild,
        user_id: UserId,
        dashboard: &Dashboard,
        door: Door,
    ) -> Result<Admission, Failure> {
        let (access, is_developer) = tokio::try_join!(
            self.guild_access(guild, user_id, dashboard, door),
            self.is_developer_mode_on(user_id)
        )?;
        let access = Access {
            settings: access.settings || is_developer,
            grants: access.grants || is_developer,
            ..access
        };
        Ok(Admission {
            access,
            is_developer,
        })
    }

    async fn guild_access(
        &self,
        guild: &Guild,
        user_id: UserId,
        dashboard: &Dashboard,
        door: Door,
    ) -> Result<Access, Failure> {
        const NONE: Access = Access {
            settings: false,
            moderation: false,
            grants: false,
        };
        let id = user_id.to_string();
        let is_granted = dashboard.users.contains(&id)
            || dashboard.moderation_users.contains(&id)
            || !dashboard.roles.is_empty()
            || !dashboard.moderation_roles.is_empty();
        if door.is_granted_only && !is_granted {
            return Ok(NONE);
        }

        let mut person = Person {
            user_id: &id,
            is_owner: guild.owner_id == user_id,
            roles: &[],
            permissions: 0,
        };
        if person.is_owner {
            return Ok(dashboard.access(person));
        }

        let member = if door.is_fresh {
            self.discord.fresh_member(guild.id, user_id).await?
        } else {
            self.discord.member(guild.id, user_id).await?
        };
        let Some(member) = member else {
            return Ok(NONE);
        };

        // Everyone has the role that shares the server's ID. Roles follow Discord's events, so
        // even a fresh look asks only for the member.
        let mut needed = vec![guild.id.cast()];
        needed.extend(&member.roles);
        let cached = self.cache.roles(guild.id);
        let mut known: Vec<_> = cached
            .iter()
            .map(|role| (role.id, role.permissions))
            .collect();
        if needed
            .iter()
            .any(|id| !known.iter().any(|(own, _)| own == id))
        {
            let roles = self.discord.guild_roles(guild.id).await?.into_iter();
            known = roles.map(|role| (role.id, role.permissions)).collect();
        }

        known.retain(|(id, _)| needed.contains(id));
        let roles: Vec<String> = known.iter().map(|(id, _)| id.to_string()).collect();
        person.roles = &roles;
        person.permissions = known
            .iter()
            .fold(Permissions::empty(), |all, (_, own)| all | *own)
            .bits();

        Ok(dashboard.access(person))
    }

    async fn answer_for_guild(
        self: &Arc<Self>,
        guild_id: GuildId,
        route: &[&str],
        call: &Call,
    ) -> Answered {
        // A handler only gets a context from here, so none can forget to check who's asking.
        let enter = |door| self.enter(guild_id, call, door);
        let input = &call.input;
        match (call.method.as_str(), route) {
            ("GET", ["access"]) => {
                #[derive(Deserialize)]
                #[serde(default, rename_all = "camelCase")]
                #[derive(Default)]
                struct Input {
                    grants_only: bool,
                    fresh: bool,
                }
                let asked: Input = read(input)?;
                let door = Door {
                    is_fresh: asked.fresh,
                    is_granted_only: asked.grants_only,
                    admits_everyone: true,
                    ..SETTINGS
                };

                Ok(enter(door).await?.describe_access())
            }
            ("GET", ["state"]) => Ok(enter(SETTINGS).await?.state()),
            ("POST", ["age-confirmation"]) => {
                enter(MODERATION.fresh()).await?.confirm_age(input).await
            }
            ("GET", ["config"]) => enter(SETTINGS).await?.config().await,
            ("PUT", ["config"]) => enter(SETTINGS).await?.save_config(input).await,
            ("POST", ["webhooks"]) => enter(SETTINGS.fresh()).await?.create_webhook(input).await,
            ("GET", ["automod-rules"]) => enter(SETTINGS).await?.native_rules().await,
            ("POST", ["plan-key", "preview"]) => {
                enter(SETTINGS.fresh()).await?.preview_plan(input).await
            }
            ("POST", ["plan-key"]) => enter(SETTINGS.fresh()).await?.redeem_plan(input).await,
            ("GET", ["plugins"]) => enter(SETTINGS).await?.plugins().await,
            ("POST", ["plugins", app_id, "keys"]) => {
                let context = enter(SETTINGS.fresh()).await?;
                context.create_plugin_key(app_id, input).await
            }
            ("PUT", ["plugins", app_id, "webhook"]) => {
                let context = enter(SETTINGS.fresh()).await?;
                context.set_plugin_webhook(app_id, input).await
            }
            ("DELETE", ["plugins", app_id, "webhook"]) => {
                let context = enter(SETTINGS.fresh()).await?;
                context.remove_plugin_webhook(app_id).await
            }
            ("POST", ["plugin-keys", key_id, "rotate"]) => {
                let context = enter(SETTINGS.fresh()).await?;
                context.rotate_plugin_key(key_id, input).await
            }
            ("DELETE", ["plugin-keys", key_id]) => {
                let context = enter(SETTINGS.fresh()).await?;
                context.revoke_plugin_key(key_id).await
            }
            ("GET", ["cases"]) => enter(MODERATION).await?.cases(input).await,
            ("GET", ["cases", id]) => enter(MODERATION).await?.case(id).await,
            ("GET", ["cases", id, "content"]) => enter(MODERATION).await?.case_content(id).await,
            ("GET", ["cases", id, "review-plan"]) => enter(MODERATION).await?.review_plan(id).await,
            ("POST", ["cases", id, "review"]) => {
                let context = enter(MODERATION.fresh()).await?;
                context.review_case(id, input).await
            }
            ("POST", ["cases", id, "move"]) => {
                enter(MODERATION.fresh()).await?.move_case(id, input).await
            }
            ("POST", ["cases", id, "punishment"]) => {
                let context = enter(MODERATION.fresh()).await?;
                context.punish_case_member(id, input).await
            }
            ("DELETE", ["cases", id, "messages"]) => {
                let context = enter(MODERATION.fresh()).await?;
                context.delete_case_messages(id).await
            }
            ("POST", ["flags"]) => enter(MODERATION.fresh()).await?.flag(input).await,
            ("DELETE", ["account-links", id]) => {
                enter(MODERATION.fresh()).await?.remove_link(id).await
            }
            ("DELETE", ["alt-patterns", id, "links"]) => {
                enter(SETTINGS).await?.remove_pattern_links(id).await
            }
            ("POST", ["alt-patterns", "test"]) => enter(SETTINGS).await?.test_pattern(input),
            ("GET", ["reports", id]) => enter(MODERATION).await?.report(id).await,
            ("GET", ["reports", id, "content"]) => {
                enter(MODERATION).await?.report_content(id).await
            }
            ("POST", ["reports", id, "review"]) => {
                let context = enter(MODERATION.fresh()).await?;
                context.review_report(id, input).await
            }
            ("DELETE", ["reports", id, "message"]) => {
                let context = enter(MODERATION.fresh()).await?;
                context.delete_reported(id, input).await
            }
            ("POST", ["reports", id, "punishment"]) => {
                let context = enter(MODERATION.fresh()).await?;
                context.punish_reported(id, input).await
            }
            ("GET", ["ban-requests", id]) => enter(MODERATION).await?.ban_request(id).await,
            ("POST", ["ban-requests", id, "review"]) => {
                let context = enter(MODERATION.fresh()).await?;
                context.review_ban_request(id, input).await
            }
            ("GET", ["live"]) => enter(MODERATION).await?.live(input).await,
            ("GET", ["overview"]) => enter(MODERATION).await?.overview().await,
            ("POST", ["flows", "test"]) => enter(SETTINGS).await?.test_flows(input).await,
            ("GET", ["members"]) => enter(MODERATION).await?.search_members(input).await,
            ("GET", ["members", id]) => enter(MODERATION).await?.member(id, input).await,
            ("GET", ["audit-log"]) => enter(MODERATION).await?.audit_log(input).await,
            ("GET", ["audit-log", "export"]) => {
                enter(MODERATION).await?.export_audit_log(input).await
            }
            ("GET", ["evidence"]) => enter(MODERATION).await?.evidence(input).await,
            ("DELETE", ["evidence"]) => {
                enter(MODERATION.fresh())
                    .await?
                    .delete_evidence(input)
                    .await
            }
            ("GET", ["statistics"]) => enter(MODERATION).await?.statistics(input).await,
            ("GET", ["errors"]) => enter(SETTINGS).await?.errors(input).await,
            ("DELETE", ["errors"]) => enter(SETTINGS.fresh()).await?.delete_errors(input).await,
            ("GET", ["custom-commands", name, "runs"]) => {
                enter(SETTINGS).await?.command_runs(name).await
            }
            ("GET", ["names"]) => enter(MODERATION).await?.names(input).await,
            _ => Err(Refusal::NoRoute),
        }
    }
}

impl Call {
    fn actor(&self) -> Result<UserId, Refusal> {
        let missing = || format!("The {USER_HEADER} header must name a user.");
        self.actor.ok_or_else(|| Refusal::BadRequest(missing()))
    }
}

/// Undoes the escapes in a part of a path.
fn decode(part: &str) -> Option<String> {
    let mut bytes = Vec::with_capacity(part.len());
    let mut rest = part.as_bytes();
    while let Some((byte, after)) = rest.split_first() {
        rest = after;
        if *byte == b'%' {
            let digits = str::from_utf8(rest.get(..2)?).ok()?;
            bytes.push(u8::from_str_radix(digits, 16).ok()?);
            rest = &rest[2..];
        } else {
            bytes.push(*byte);
        }
    }

    String::from_utf8(bytes).ok()
}

impl Context {
    fn describe_access(&self) -> Value {
        let Admission {
            access,
            is_developer,
        } = self.admission;
        let guild = &self.guild;
        let mut body = json!({
            "allowed": access.settings,
            "canModerate": access.moderation,
            "canManageAccess": access.grants,
            "developer": is_developer.then(|| json!({ "name": guild.name, "icon": guild.icon })),
        });

        if is_developer {
            body["isDeveloper"] = true.into();
        }

        body
    }

    /// Describes the server's channels and roles, as far as the dashboard needs them.
    fn state(&self) -> Value {
        let cache = &self.app.cache;
        let guild = &self.guild;
        let channels = cache.channels(guild.id);
        let me = cache.me().and_then(|me| cache.member(guild.id, me.user.id));
        let everyone = cache.role(guild.id, guild.id.cast());

        let permanent = || {
            let channels = channels.iter();
            channels.filter(|channel| !channel.is_thread() && !channel.is_hidden())
        };
        let public: Vec<_> = permanent()
            .filter(|channel| everyone.is_some() && cache.is_public(guild.id, channel))
            .map(|channel| channel.id)
            .collect();
        let manageable: Vec<_> = permanent()
            .filter(|channel| {
                let own = me
                    .as_ref()
                    .and_then(|me| cache.channel_permissions(guild.id, channel.id, me));
                own.is_some_and(|own| {
                    own.contains(Permissions::VIEW_CHANNEL | Permissions::MANAGE_MESSAGES)
                })
            })
            .map(|channel| channel.id)
            .collect();

        let channels = channels.iter().map(|channel| {
            let id = channel.id.to_string();

            // Discord makes up the name of a channel Repaint can't view. It stays listed, so
            // settings that name it still save.
            let hidden = || {
                format!(
                    "hidden from Repaint (…{})",
                    &id[id.len().saturating_sub(4)..]
                )
            };

            let name = if channel.is_hidden() {
                json!(hidden())
            } else {
                json!(channel.name)
            };

            json!({ "id": id, "name": name, "type": channel.kind })
        });

        let roles = cache.roles(guild.id);
        let roles = roles.iter().map(|role| {
            let colors = json!({ "primary": role.colors.primary });
            json!({ "id": role.id, "name": role.name, "colors": colors })
        });
        let icon = guild.icon.as_ref();
        let icon =
            icon.map(|icon| format!("https://cdn.discordapp.com/icons/{}/{icon}.png", guild.id));

        json!({
            "guild": {
                "id": guild.id,
                "name": guild.name,
                "iconUrl": icon,
                "available": !guild.unavailable,
            },
            "channels": channels.collect::<Value>(),
            "publicChannelIds": public,
            "manageableChannelIds": manageable,
            "roles": roles.collect::<Value>(),
            "updatedAt": crate::lib::variables::iso(Timestamp::now()),
        })
    }

    /// Saves that a moderator confirmed they're an adult.
    async fn confirm_age(&self, input: &Value) -> Answered {
        #[derive(Deserialize)]
        struct Input {
            version: i32,
        }
        let Input { version } = read(input)?;
        if version != AGE_WORDING {
            return rejected("The wording has changed. Reload the page and read it again.");
        }

        let now = Timestamp::now();
        let confirmation = (
            age_confirmation::confirmed_at.eq(now),
            age_confirmation::method.eq("dashboard"),
            age_confirmation::wording_version.eq(version),
        );

        let mut connection = self.app.database.get().await?;
        diesel::insert_into(age_confirmation::table)
            .values((
                age_confirmation::user_id.eq(self.actor.to_string()),
                confirmation,
            ))
            .on_conflict(age_confirmation::user_id)
            .do_update()
            .set(confirmation)
            .execute(&mut connection)
            .await?;

        Ok(json!({ "confirmedAt": now.as_millisecond() }))
    }

    fn shown_key(&self, case_id: i32) -> String {
        let namespace = &self.app.dashboard.namespace;
        let guild_id = self.guild.id;
        format!(
            "{namespace}:dashboard:shown:{guild_id}:{case_id}:{}",
            self.actor
        )
    }

    /// Remembers which signals' text the user was shown in a case.
    async fn record_shown(&self, case_id: i32, signal_ids: &[i32]) -> Result<(), Failure> {
        let ids = json!(signal_ids).to_string();
        self.app
            .keep_key(&self.shown_key(case_id), &ids, SHOWN_TEXT)
            .await
    }

    async fn read_shown(&self, case_id: i32) -> Result<Vec<i32>, Failure> {
        let mut command = redis::cmd("GET");
        command.arg(self.shown_key(case_id));
        let ids: Option<String> = self.app.ask_redis(&command).await?;
        Ok(ids
            .and_then(|ids| serde_json::from_str(&ids).ok())
            .unwrap_or_default())
    }
}

// Who people are. Pages don't wait long for names they have to ask Discord for.

/// How long a page waits for names, and how long a request that's only about names does.
const NAME_TIME: Duration = Duration::from_millis(250);
const FULL_NAME_TIME: Duration = Duration::from_secs(4);

/// How many names Discord is asked for at once for one server, and how many more may wait.
const NAMES_AT_ONCE: usize = 2;
const MAX_WAITING_NAMES: usize = 500;

#[derive(Clone)]
struct Named {
    name: Arc<str>,
    username: Arc<str>,
}

impl Named {
    fn member(member: &Member) -> Self {
        Self {
            name: member.display_name().into(),
            username: (*member.user.username).into(),
        }
    }
}

/// The names of people who aren't members anymore, or not known yet.
struct People {
    /// None for someone Discord doesn't know.
    held: Remembered<(GuildId, UserId), Option<Named>>,
    failed: Recent<(GuildId, UserId)>,
    lines: Mutex<HashMap<GuildId, Arc<Semaphore>>>,
}

impl Default for People {
    fn default() -> Self {
        Self {
            held: Remembered::new(20_000, Duration::from_secs(30 * 60)),
            failed: Recent::new(20_000),
            lines: Mutex::default(),
        }
    }
}

impl App {
    async fn name_person(&self, guild_id: GuildId, id: UserId) -> Option<Named> {
        // Discord's events keep members current, so they're newer than a held name.
        if let Some(member) = self.cache.member(guild_id, id) {
            return Some(Named::member(&member));
        }

        let people = &self.dashboard.people;
        let key = (guild_id, id);
        if people.failed.has(&key) {
            return None;
        }

        let look_up = async {
            let line = {
                let mut lines = lock(&people.lines);
                lines.retain(|_, line| Arc::strong_count(line) > 1);
                let create = || Arc::new(Semaphore::new(NAMES_AT_ONCE));
                Arc::clone(lines.entry(guild_id).or_insert_with(create))
            };
            if Arc::strong_count(&line) > MAX_WAITING_NAMES + NAMES_AT_ONCE + 1 {
                return Err(None::<DiscordError>);
            }

            let _place = line.acquire().await;
            let member = self
                .discord
                .fresh_member(guild_id, id)
                .await
                .map_err(Some)?;
            if let Some(member) = member {
                return Ok(Some(Named::member(&member)));
            }

            let user = self.discord.user(id).await.map_err(Some)?;

            Ok(user.map(|user| Named {
                name: user.display_name().into(),
                username: (*user.username).into(),
            }))
        };

        match people.held.get(key, look_up).await {
            Ok(named) => named,
            Err(error) => {
                if let Some(error) = error {
                    people.failed.claim(key, Duration::from_secs(60));
                    let operation = "Could not name a person on the dashboard.";
                    self.report(&error.into(), operation, Place::server(guild_id));
                }
                None
            }
        }
    }

    /// Gets people's names, by their IDs. Those that take too long are left out, and will be known
    /// the next time.
    async fn name_people(
        self: &Arc<Self>,
        guild_id: GuildId,
        ids: impl IntoIterator<Item = String>,
        time: Duration,
    ) -> HashMap<String, Option<Named>> {
        let until = Instant::now() + time;
        let ids: HashSet<String> = ids.into_iter().collect();
        let asked: Vec<_> = ids
            .into_iter()
            .filter_map(|id| {
                let app = Arc::clone(self);
                let user_id = id.parse().ok()?;
                let name = async move { app.name_person(guild_id, user_id).await };
                // They go on when nobody waits for them any longer.
                Some((id, self.tasks.spawn(name)))
            })
            .collect();

        let mut named = HashMap::new();
        for (id, name) in asked {
            if let Ok(Ok(name)) = timeout_at(until, name).await {
                named.insert(id, name);
            }
        }

        named
    }
}

/// What a page needs to know of people and channels, for whoever looks at it.
struct Lookups {
    app: Arc<App>,
    guild_id: GuildId,
    viewer: Arc<Member>,
    people: HashMap<String, Option<Named>>,
    /// Those of the channels asked about that they can read.
    readable: HashSet<String>,
    /// Whether they may know who's banned.
    sees_bans: bool,
}

fn describe_person(id: &str, named: Option<&Named>) -> Value {
    json!({
        "id": id,
        "name": named.map(|named| &*named.name),
        "username": named.map(|named| &*named.username),
    })
}

impl Lookups {
    fn person(&self, id: impl ToString) -> Value {
        let id = id.to_string();
        describe_person(&id, self.people.get(&id).and_then(Option::as_ref))
    }

    fn someone(&self, id: Option<&str>) -> Option<Value> {
        id.map(|id| self.person(id))
    }

    /// Describes a channel, with its name if they can see it.
    fn channel(&self, id: impl ToString) -> Value {
        let id = id.to_string();
        let guild_id = self.guild_id;
        let viewer = &self.viewer;
        let name = id
            .parse()
            .ok()
            .and_then(|id: ChannelId| self.app.visible_channel_name(guild_id, id, viewer));
        json!({ "id": id, "name": name })
    }

    fn can_read(&self, channel_id: &str) -> bool {
        self.readable.contains(channel_id)
    }
}

impl Context {
    /// Finds out what a page needs.
    ///
    /// # Arguments
    ///
    /// * `channels` - The channels it has to know about whether they can be read.
    async fn lookups(
        &self,
        viewer: Arc<Member>,
        people: impl IntoIterator<Item = String>,
        channels: impl IntoIterator<Item = String>,
        time: Duration,
    ) -> Lookups {
        let guild_id = self.guild.id;
        let channels: HashSet<String> = channels.into_iter().collect();
        let mut checks = Vec::new();
        for channel in channels {
            let app = &self.app;
            let viewer = &viewer;
            checks.push(async move {
                let id = channel.parse().ok()?;
                let can_read = app.can_read_channel(guild_id, id, viewer).await;
                can_read.then_some(channel)
            });
        }

        let readable = join_all(checks).await.into_iter().flatten().collect();
        let own = self.app.cache.permissions(guild_id, &viewer);

        Lookups {
            people: self.app.name_people(guild_id, people, time).await,
            readable,
            sees_bans: own.intersects(Permissions::BAN_MEMBERS | Permissions::ADMINISTRATOR),
            app: Arc::clone(&self.app),
            guild_id,
            viewer,
        }
    }

    async fn names(&self, input: &Value) -> Answered {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Input {
            user_ids: Vec<UserId>,
        }
        let Input { user_ids } = read(input)?;
        ensure((1..=100).contains(&user_ids.len()), "userIds")?;

        let ids = user_ids.iter().map(ToString::to_string);
        let app = &self.app;
        let guild_id = self.guild.id;
        let named = app.name_people(guild_id, ids, FULL_NAME_TIME).await;
        let people = user_ids.iter().filter_map(|id| {
            let id = id.to_string();
            Some(describe_person(&id, named.get(&id)?.as_ref()))
        });

        Ok(people.collect())
    }
}

// The dashboard shows answers written for Discord as plain text.

const FALLBACK_TEXT: &str = "That couldn't be done.";

#[expect(clippy::expect_used, reason = "the pattern is written here")]
static MARKUP: LazyLock<Regex> = LazyLock::new(|| {
    let pattern = r"(<#\d+>)|(<@&\d+>)|(<@!?\d+>)|(<a?:(?-u:\w)+:\d+>)|<t:(\d+)(?::(?-u:\w))?>|(\*\*|__|~~|`)";
    Regex::new(pattern).expect("the pattern is fine")
});

/// Takes what only Discord can show out of a text.
fn plain_text(text: &str) -> String {
    let mut plain = String::with_capacity(text.len());
    let mut end = 0;
    for found in MARKUP.captures_iter(text) {
        let Some(whole) = found.get_match() else {
            continue;
        };

        plain.push_str(&text[end..whole.start()]);
        end = whole.end();

        if found.get_group(1).is_some() {
            plain.push_str("a channel");
        } else if found.get_group(2).is_some() {
            plain.push_str("a role");
        } else if found.get_group(3).is_some() {
            plain.push_str("that member");
        } else if let Some(seconds) = found.get_group(5) {
            let time = text[seconds.range()].parse();
            let time = time.ok().and_then(|time| Timestamp::from_second(time).ok());
            if let Some(time) = time {
                plain.push_str(&time.strftime("%a, %d %b %Y %H:%M:%S GMT").to_string());
            }
        }
    }

    plain.push_str(&text[end..]);

    let mut spaced = String::with_capacity(plain.len());
    let mut rest = plain.as_str();
    while let Some(start) = rest.find([' ', '\t']) {
        let after = rest[start..].trim_start_matches([' ', '\t']);
        let gap = &rest[start..rest.len() - after.len()];
        spaced.push_str(&rest[..start]);
        spaced.push_str(if gap.len() > 1 { " " } else { gap });
        rest = after;
    }

    spaced.push_str(rest);

    spaced.trim().to_owned()
}

/// Gets what a message says, from the first part of it that says something.
fn said(body: &Object) -> Option<String> {
    fn text(value: Option<&Value>) -> Option<&str> {
        value?.as_str().filter(|text| !text.is_empty())
    }
    fn shown(components: &Value) -> Option<&str> {
        components.as_array()?.iter().find_map(|component| {
            let own = text(component.get("content"));
            own.or_else(|| shown(component.get("components")?))
        })
    }
    let embed = body.get("embeds").and_then(|embeds| embeds.get(0));
    let in_embed = |path: &str| text(embed?.pointer(path));
    let said = text(body.get("content"))
        .or_else(|| in_embed("/description"))
        .or_else(|| in_embed("/fields/0/value"))
        .or_else(|| in_embed("/title"))
        .or_else(|| shown(body.get("components")?));

    said.map(plain_text).filter(|said| !said.is_empty())
}

/// Answers with what a command would have said, and whether it worked.
fn told(reply: &Reply) -> Value {
    let body = match &reply.message {
        Some(Rendered::Ready { body, .. }) => Some(body),
        _ => None,
    };
    json!({
        "done": body.is_some() && reply.kind == Kind::Normal,
        "message": body.and_then(said).unwrap_or_else(|| FALLBACK_TEXT.to_owned()),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn writes_plain_text() {
        let text = "**Muted** <@!1234> in <#5>   until <t:0:R> <:yes:12> for `spam`";
        let plain = "Muted that member in a channel until Thu, 01 Jan 1970 00:00:00 GMT for spam";
        assert_eq!(plain_text(text), plain);
        assert_eq!(decode("a%20b%C3%A9").as_deref(), Some("a bé"));
        assert_eq!(decode("%zz"), None);
    }
}
