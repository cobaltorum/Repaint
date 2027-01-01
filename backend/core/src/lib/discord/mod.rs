//! Requests to Discord. Twilight's rate limiter decides when each may go, but not its HTTP client:
//! that one asks again at once when Discord limits the whole bot, and can't say that it's waiting.

mod messages;

use std::{
    borrow::Cow,
    collections::HashMap,
    sync::{Arc, Mutex, PoisonError},
    time::{Duration, Instant},
};

use repaint_service::{log, warning};
use reqwest::{
    Response, StatusCode, Url,
    header::{AUTHORIZATION, CONTENT_TYPE, HeaderMap, RETRY_AFTER},
    multipart::{Form, Part},
};
use serde::{
    Deserialize, Serialize,
    de::{DeserializeOwned, IgnoredAny},
};
use serde_json::{Value, json, value::RawValue};
use tokio::time;
use twilight_http_ratelimiting::{Endpoint, Method, Permit, RateLimitHeaders, RateLimiter};
use twilight_model::id::{
    Id,
    marker::{ApplicationMarker, AuditLogEntryMarker, CommandMarker, GenericMarker, WebhookMarker},
};

use crate::lib::{
    cache::{Cache, Channel, Member, MemberPatch, Role, User},
    error_log::Problem,
    utils::{ChannelId, GuildId, RoleId, UserId},
};
pub use messages::{Attachment, EPHEMERAL, ReceivedMessage, SentMessage, Webhook, WebhookMessage};

const ORIGIN: &str = "https://discord.com";

/// How long one attempt may take.
const TIMEOUT: Duration = Duration::from_secs(15);

/// How often a request is tried again when Discord has problems.
const RETRIES: u32 = 3;

/// Shorter waits for a rate limit are normal, and not worth a log line.
const LOGGED_WAIT: Duration = Duration::from_secs(10);

/// Characters that a URL can hold as they are, like JavaScript's encodeURIComponent.
const PLAIN: &[u8] = b"-_.!~*'()";

/// Discord's API, as the bot.
pub struct Discord {
    http: reqwest::Client,
    authorization: Box<str>,
    origin: Box<str>,
    limits: RateLimiter,
    /// Until when Discord told the whole bot to wait.
    paused_until: Mutex<Option<Instant>>,
    /// The channels of direct messages, by who they're with.
    direct_messages: Mutex<HashMap<UserId, ChannelId>>,
    cache: Arc<Cache>,
}

/// A file to send along.
#[derive(Clone, Debug)]
pub struct File {
    pub name: String,
    pub data: Vec<u8>,
    /// None leaves it to Discord, which goes by the name.
    pub content_type: Option<String>,
}

/// A request that's being put together.
struct Request<'a> {
    method: Method,
    /// After the API's version, with its query.
    path: String,
    body: Option<Vec<u8>>,
    files: &'a [File],
    reason: Option<&'a str>,
    /// Whether it fails when it's rate limited, instead of waiting.
    is_impatient: bool,
}

impl<'a> Request<'a> {
    fn new(method: Method, path: String) -> Self {
        Self {
            method,
            path,
            body: None,
            files: &[],
            reason: None,
            is_impatient: false,
        }
    }

    fn json(mut self, body: &impl Serialize) -> Result<Self, DiscordError> {
        let body = serde_json::to_vec(body)
            .map_err(|error| DiscordError::Unexpected(self.label(), error.to_string()))?;
        self.body = Some(body);
        Ok(self)
    }

    fn files(mut self, files: &'a [File]) -> Self {
        self.files = files;
        self
    }

    /// Says why in the server's audit log.
    fn reason(mut self, reason: Option<&'a str>) -> Self {
        self.reason = reason;
        self
    }

    fn impatient(mut self) -> Self {
        self.is_impatient = true;
        self
    }

    /// Answers to interactions and messages from webhooks hold their own token.
    fn has_own_token(&self) -> bool {
        let mut parts = self.path.split(['/', '?']);
        match parts.next() {
            Some("interactions") => true,
            Some("webhooks") => parts.nth(1).is_some_and(|token| !token.is_empty()),
            _ => false,
        }
    }

    /// Names it in logs, without tokens.
    fn label(&self) -> String {
        let path = self.path.split('?').next().unwrap_or_default();
        let parts = path.split('/').enumerate();
        let has_token = self.has_own_token();
        let parts: Vec<_> = parts
            .map(|(index, part)| {
                if has_token && index == 2 {
                    "[token]"
                } else {
                    part
                }
            })
            .collect();

        format!("{} {}", self.method.name(), parts.join("/"))
    }

    /// Gets what Discord counts it toward: its path without the IDs that share a limit. None for
    /// answers to interactions, which have no limit.
    fn endpoint(&self) -> Option<Endpoint> {
        let path = self.path.split('?').next().unwrap_or_default();
        let mut parts: Vec<&str> = path.split('/').collect();
        if parts[0] == "interactions" {
            return None;
        }

        let has_limits_of_its_own = matches!(parts[0], "channels" | "guilds" | "webhooks");
        for (index, part) in parts.iter_mut().enumerate().skip(1) {
            let is_id = part.bytes().all(|byte| byte.is_ascii_digit());
            if is_id && !(index == 1 && has_limits_of_its_own) {
                *part = "id";
            }
        }

        // Every emoji counts toward the same limit.
        if let Some(index) = parts.iter().position(|part| *part == "reactions") {
            parts.truncate(index + 1);
        }

        Some(Endpoint {
            method: self.method,
            path: parts.join("/"),
        })
    }
}

/// Makes the client that gets files Discord hosts, which no redirect can send elsewhere.
pub fn downloader() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|error| format!("The HTTP client can't start: {error}."))
}

impl Discord {
    pub fn new(token: &str, cache: Arc<Cache>) -> Result<Self, String> {
        Self::at(ORIGIN, token, cache)
    }

    pub fn at(origin: &str, token: &str, cache: Arc<Cache>) -> Result<Self, String> {
        let http = reqwest::Client::builder()
            .user_agent("DiscordBot (https://github.com/cobaltorum/Repaint, 1.0)")
            .timeout(TIMEOUT)
            .build()
            .map_err(|error| format!("The HTTP client can't start: {error}."))?;

        Ok(Self {
            http,
            authorization: format!("Bot {token}").into(),
            origin: origin.into(),
            limits: RateLimiter::default(),
            paused_until: Mutex::default(),
            direct_messages: Mutex::default(),
            cache,
        })
    }

    /// Sends a request, waiting for its rate limit and trying again when Discord has problems.
    async fn send<Reply: DeserializeOwned>(
        &self,
        request: Request<'_>,
    ) -> Result<Reply, DiscordError> {
        let label = request.label();
        let endpoint = request.endpoint();
        let mut retries = 0;

        loop {
            let permit = match &endpoint {
                Some(endpoint) => Some(self.permit(&request, endpoint, &label).await?),
                None => None,
            };

            let response = match self.build(&request).send().await {
                Ok(response) => response,
                Err(_) if retries < RETRIES => {
                    retries += 1;
                    continue;
                }
                // The address can hold a webhook's token.
                Err(error) => {
                    let error = error.without_url().to_string();
                    return Err(DiscordError::Unreachable(label, error));
                }
            };

            if let Some(permit) = permit {
                permit.complete(read_limits(response.headers()));
            }

            match response.status() {
                StatusCode::TOO_MANY_REQUESTS => {
                    let (wait, is_global) = self.read_wait(response.headers(), &label);
                    if request.is_impatient {
                        return Err(DiscordError::RateLimited {
                            request: label,
                            wait,
                            is_global,
                        });
                    }

                    time::sleep(wait).await;
                }
                status if status.is_server_error() && retries < RETRIES => retries += 1,
                status if status.is_success() => return read(response, label).await,
                _ => return Err(DiscordError::read(response, label).await),
            }
        }
    }

    fn build(&self, request: &Request<'_>) -> reqwest::RequestBuilder {
        let method = match request.method {
            Method::Delete => reqwest::Method::DELETE,
            Method::Patch => reqwest::Method::PATCH,
            Method::Post => reqwest::Method::POST,
            Method::Put => reqwest::Method::PUT,
            _ => reqwest::Method::GET,
        };

        let address = format!("{}/api/v10/{}", self.origin, request.path);
        let mut builder = self.http.request(method, address);

        if !request.has_own_token() {
            builder = builder.header(AUTHORIZATION, &*self.authorization);
        }

        if let Some(reason) = request.reason {
            builder = builder.header("x-audit-log-reason", &*encode(reason));
        }

        match &request.body {
            Some(body) if request.files.is_empty() => builder
                .header(CONTENT_TYPE, "application/json")
                .body(body.clone()),
            body => {
                if request.files.is_empty() {
                    return builder;
                }

                let mut form = Form::new();
                for (index, file) in request.files.iter().enumerate() {
                    let mut part = Part::bytes(file.data.clone());
                    let kind = file.content_type.as_deref();
                    if let Some(kind) = kind.and_then(|kind| kind.parse().ok()) {
                        part = part.headers(HeaderMap::from_iter([(CONTENT_TYPE, kind)]));
                    }
                    let part = part.file_name(file.name.clone());
                    form = form.part(format!("files[{index}]"), part);
                }

                if let Some(body) = body {
                    form = form.part("payload_json", Part::bytes(body.clone()));
                }

                builder.multipart(form)
            }
        }
    }

    /// Waits until a request may go.
    async fn permit(
        &self,
        request: &Request<'_>,
        endpoint: &Endpoint,
        label: &str,
    ) -> Result<Permit, DiscordError> {
        if request.is_impatient {
            let refuse = |wait, is_global| DiscordError::RateLimited {
                request: label.to_owned(),
                wait,
                is_global,
            };
            if let Some(wait) = self.pause() {
                return Err(refuse(wait, true));
            }

            let bucket = self.limits.bucket(endpoint.clone()).await;

            if let Some(bucket) = bucket.filter(|bucket| bucket.remaining == 0) {
                let wait = bucket.reset_at.saturating_duration_since(Instant::now());
                if !wait.is_zero() {
                    return Err(refuse(wait, false));
                }
            }
        } else if !request.has_own_token() {
            while let Some(wait) = self.pause() {
                time::sleep(wait).await;
            }
        }

        let mut permit = self.limits.acquire(endpoint.clone());
        if let Ok(permit) = time::timeout(LOGGED_WAIT, &mut permit).await {
            return Ok(permit);
        }

        warning!(
            "{label} has waited {} for Discord's rate limit, and still does.",
            log::duration(LOGGED_WAIT)
        );

        Ok(permit.await)
    }

    /// Gets how much longer the whole bot has to wait.
    fn pause(&self) -> Option<Duration> {
        let paused = self
            .paused_until
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        let wait = paused.as_ref()?.checked_duration_since(Instant::now())?;
        Some(wait).filter(|wait| !wait.is_zero())
    }

    /// Reads how long Discord says to wait, and whether the whole bot has to, which it then does.
    fn read_wait(&self, headers: &HeaderMap, label: &str) -> (Duration, bool) {
        let seconds = header(headers, RETRY_AFTER.as_str())
            .and_then(|seconds| seconds.parse::<f64>().ok())
            .and_then(|seconds| Duration::try_from_secs_f64(seconds).ok());
        let wait = seconds.unwrap_or(Duration::from_secs(1));

        // Without a bucket, it's not Discord's API that answered but what protects it.
        let is_global = headers.contains_key("x-ratelimit-global")
            || header(headers, RateLimitHeaders::SCOPE) == Some("global")
            || !headers.contains_key(RateLimitHeaders::BUCKET);

        if is_global {
            let until = Instant::now() + wait;
            let mut paused = self
                .paused_until
                .lock()
                .unwrap_or_else(PoisonError::into_inner);
            *paused = Some(paused.map_or(until, |known| known.max(until)));
        }

        if is_global || wait >= LOGGED_WAIT {
            let who = if is_global { "every request" } else { label };
            warning!(
                "Discord rate limited {who}; trying again in {}.",
                log::duration(wait)
            );
        }

        (wait, is_global)
    }
}

async fn read<Reply: DeserializeOwned>(
    response: Response,
    label: String,
) -> Result<Reply, DiscordError> {
    let body = match response.bytes().await {
        Ok(body) => body,
        Err(error) => {
            let error = error.without_url().to_string();
            return Err(DiscordError::Unreachable(label, error));
        }
    };

    let body: &[u8] = if body.is_empty() { b"null" } else { &body };
    serde_json::from_slice(body).map_err(|error| DiscordError::Unexpected(label, error.to_string()))
}

/// Reads what a response says about its rate limit, or none when it has none.
fn read_limits(headers: &HeaderMap) -> Option<RateLimitHeaders> {
    let reset_after: f64 = header(headers, RateLimitHeaders::RESET_AFTER)?
        .parse()
        .ok()?;
    let reset_after = Duration::try_from_secs_f64(reset_after).ok()?;

    Some(RateLimitHeaders {
        bucket: header(headers, RateLimitHeaders::BUCKET)?.into(),
        limit: header(headers, RateLimitHeaders::LIMIT)?.parse().ok()?,
        remaining: header(headers, RateLimitHeaders::REMAINING)?.parse().ok()?,
        reset_at: Instant::now() + reset_after,
    })
}

fn header<'a>(headers: &'a HeaderMap, name: &str) -> Option<&'a str> {
    headers.get(name)?.to_str().ok()
}

/// Encodes text for a URL or header.
fn encode(text: &str) -> Cow<'_, str> {
    let is_plain = |byte: u8| byte.is_ascii_alphanumeric() || PLAIN.contains(&byte);
    if text.bytes().all(is_plain) {
        return text.into();
    }

    text.bytes()
        .map(|byte| {
            if is_plain(byte) {
                char::from(byte).to_string()
            } else {
                format!("%{byte:02X}")
            }
        })
        .collect()
}

/// Discord's code for someone who shares no server with Repaint.
const NO_SHARED_SERVER: u64 = 50_278;

/// Discord's names for an edit that adds Components V2 to a message or takes them away.
const LAYOUT_REFUSALS: [&str; 2] = [
    "MESSAGE_CANNOT_USE_LEGACY_FIELDS_WITH_COMPONENTS_V2",
    "MESSAGE_CANNOT_REMOVE_COMPONENTS_V2_FLAG",
];

/// Why Discord didn't do something. Each starts with the request it's about.
#[derive(Debug, thiserror::Error)]
pub enum DiscordError {
    #[error("Discord refused {request}: {message} (status {status}, code {code})")]
    Refused {
        request: String,
        status: u16,
        /// Discord's own code for the reason, or 0.
        code: u64,
        message: String,
        /// Whether the message it's about has or lacks Components V2, which can't be changed.
        is_layout_refused: bool,
    },
    /// Only for requests that don't wait.
    #[error("Discord rate limited {request}")]
    RateLimited {
        request: String,
        wait: Duration,
        /// Whether every request has to wait, not only ones like this.
        is_global: bool,
    },
    #[error("Discord didn't answer {0}: {1}")]
    Unreachable(String, String),
    #[error("Discord's answer to {0} can't be read: {1}")]
    Unexpected(String, String),
}

impl DiscordError {
    async fn read(response: Response, request: String) -> Self {
        #[derive(Default, Deserialize)]
        struct Body {
            #[serde(default)]
            code: u64,
            #[serde(default)]
            message: String,
            #[serde(default)]
            errors: Value,
        }

        let status = response.status();
        let body = response.bytes().await.unwrap_or_default();
        let mut body: Body = serde_json::from_slice(&body).unwrap_or_default();
        if body.message.is_empty() {
            body.message = status.canonical_reason().unwrap_or("no reason").to_owned();
        }

        let details = body.errors.to_string();
        let is_layout_refused = LAYOUT_REFUSALS
            .iter()
            .any(|code| details.contains(&format!("\"{code}\"")));

        Self::Refused {
            request,
            status: status.as_u16(),
            code: body.code,
            message: body.message,
            is_layout_refused,
        }
    }

    /// Whether Discord says that what was asked for doesn't exist.
    pub fn is_not_found(&self) -> bool {
        self.status() == Some(StatusCode::NOT_FOUND.as_u16())
    }

    /// Whether someone couldn't be messaged since they share no server with Repaint, as after they
    /// left.
    pub fn is_unreachable_user(&self) -> bool {
        matches!(
            self,
            Self::Refused {
                code: NO_SHARED_SERVER,
                ..
            }
        )
    }

    pub fn status(&self) -> Option<u16> {
        match self {
            Self::Refused { status, .. } => Some(*status),
            _ => None,
        }
    }

    /// Gets what a server's error log says about it, if its owner can do something.
    pub fn problem(&self) -> Option<Problem> {
        match self {
            Self::Refused { code, status, .. } => Problem::from_code(&code.to_string())
                .or_else(|| (*status >= 500).then_some(Problem::DiscordUnavailable)),
            Self::RateLimited { .. } => Some(Problem::RateLimited),
            _ => None,
        }
    }
}

/// A user who's banned from a server.
#[derive(Clone, Debug, Deserialize)]
pub struct Ban {
    pub reason: Option<String>,
}

impl Discord {
    /// Gets a member, asking Discord if they weren't seen lately. None means that they aren't in
    /// the server.
    pub async fn member(
        &self,
        guild_id: GuildId,
        id: UserId,
    ) -> Result<Option<Arc<Member>>, DiscordError> {
        if let Some(member) = self.cache.member(guild_id, id) {
            return Ok(Some(member));
        }
        self.fresh_member(guild_id, id).await
    }

    /// Gets a member as they are now, whatever is remembered.
    pub async fn fresh_member(
        &self,
        guild_id: GuildId,
        id: UserId,
    ) -> Result<Option<Arc<Member>>, DiscordError> {
        let path = format!("guilds/{guild_id}/members/{id}");
        let found = self.find::<MemberPatch>(path).await?;
        Ok(found.and_then(|member| self.cache.remember_member(guild_id, member)))
    }

    /// Changes a member's nickname, roles or timeout.
    pub async fn edit_member(
        &self,
        guild_id: GuildId,
        id: UserId,
        changes: &Value,
        reason: Option<&str>,
    ) -> Result<Option<Arc<Member>>, DiscordError> {
        let path = format!("guilds/{guild_id}/members/{id}");
        let request = Request::new(Method::Patch, path).json(changes)?;
        let changed: MemberPatch = self.send(request.reason(reason)).await?;
        Ok(self.cache.remember_member(guild_id, changed))
    }

    pub async fn add_role(
        &self,
        guild_id: GuildId,
        id: UserId,
        role_id: RoleId,
        reason: &str,
    ) -> Result<(), DiscordError> {
        let path = format!("guilds/{guild_id}/members/{id}/roles/{role_id}");
        let request = Request::new(Method::Put, path).reason(Some(reason));
        self.send::<IgnoredAny>(request).await.map(drop)
    }

    pub async fn kick(
        &self,
        guild_id: GuildId,
        id: UserId,
        reason: Option<&str>,
    ) -> Result<(), DiscordError> {
        let path = format!("guilds/{guild_id}/members/{id}");
        let request = Request::new(Method::Delete, path).reason(reason);
        self.send::<IgnoredAny>(request).await.map(drop)
    }

    /// Bans someone, who doesn't need to be in the server.
    ///
    /// # Arguments
    ///
    /// * `delete_seconds` - How much of their latest messages Discord deletes.
    pub async fn create_ban(
        &self,
        guild_id: GuildId,
        id: UserId,
        delete_seconds: i64,
        reason: Option<&str>,
    ) -> Result<(), DiscordError> {
        let request = Request::new(Method::Put, format!("guilds/{guild_id}/bans/{id}"))
            .json(&json!({ "delete_message_seconds": delete_seconds }))?;
        self.send::<IgnoredAny>(request.reason(reason))
            .await
            .map(drop)
    }

    pub async fn remove_ban(
        &self,
        guild_id: GuildId,
        id: UserId,
        reason: Option<&str>,
    ) -> Result<(), DiscordError> {
        let path = format!("guilds/{guild_id}/bans/{id}");
        let request = Request::new(Method::Delete, path).reason(reason);
        self.send::<IgnoredAny>(request).await.map(drop)
    }

    /// Gets a user, asking Discord if they weren't seen lately.
    pub async fn user(&self, id: UserId) -> Result<Option<Arc<User>>, DiscordError> {
        if let Some(user) = self.cache.user(id) {
            return Ok(Some(user));
        }
        let found = self.find::<User>(format!("users/{id}")).await?;
        Ok(found.map(|user| self.cache.remember_user(user)))
    }

    /// Gets a user as they are now, with the banner that events leave out.
    pub async fn fresh_user(&self, id: UserId) -> Result<Option<Arc<User>>, DiscordError> {
        let found = self.find::<User>(format!("users/{id}")).await?;
        Ok(found.map(|user| self.cache.remember_user(user)))
    }

    /// Gets a page of a server's members, by their IDs. They aren't remembered.
    ///
    /// # Arguments
    ///
    /// * `after` - The last member of the page before.
    pub async fn members(
        &self,
        guild_id: GuildId,
        after: &str,
        limit: usize,
    ) -> Result<Vec<Member>, DiscordError> {
        let path = format!("guilds/{guild_id}/members?limit={limit}&after={after}");
        self.list_members(path).await
    }

    async fn list_members(&self, path: String) -> Result<Vec<Member>, DiscordError> {
        let found: Vec<MemberPatch> = self.send(Request::new(Method::Get, path)).await?;
        let found = found.into_iter().filter_map(|mut member| {
            let user = Arc::new(member.user.take()?);
            Some(member.apply(None, user))
        });
        Ok(found.collect())
    }

    /// Finds members whose name or nickname starts with a text.
    pub async fn search_members(
        &self,
        guild_id: GuildId,
        text: &str,
        limit: usize,
    ) -> Result<Vec<Member>, DiscordError> {
        let encoded = Url::parse_with_params("http://discord", [("query", text)]).ok();
        let query = encoded.as_ref().and_then(Url::query).unwrap_or_default();
        let path = format!("guilds/{guild_id}/members/search?limit={limit}&{query}");
        self.list_members(path).await
    }

    /// Gets a user's ban, or none when they aren't banned.
    pub async fn ban(&self, guild_id: GuildId, id: UserId) -> Result<Option<Ban>, DiscordError> {
        self.find(format!("guilds/{guild_id}/bans/{id}")).await
    }

    /// Gets something, or none when it doesn't exist.
    async fn find<Found: serde::de::DeserializeOwned>(
        &self,
        path: String,
    ) -> Result<Option<Found>, DiscordError> {
        match self.send(Request::new(Method::Get, path)).await {
            Ok(found) => Ok(Some(found)),
            Err(error) if error.is_not_found() => Ok(None),
            Err(error) => Err(error),
        }
    }
}

#[derive(Deserialize)]
struct InGuild {
    guild_id: Option<GuildId>,
}

impl Discord {
    /// Gets a server's channel or thread, asking Discord if it isn't known. None means that it
    /// doesn't exist or belongs to another server.
    pub async fn channel(
        &self,
        guild_id: GuildId,
        id: ChannelId,
    ) -> Result<Option<Arc<Channel>>, DiscordError> {
        if let Some(channel) = self.cache.channel(guild_id, id) {
            return Ok(Some(channel));
        }
        let path = format!("channels/{id}");
        let Some(found) = self.find::<Box<RawValue>>(path).await? else {
            return Ok(None);
        };
        self.remember_channel(guild_id, &found)
    }

    /// Changes a channel's settings.
    pub async fn edit_channel(
        &self,
        guild_id: GuildId,
        id: ChannelId,
        changes: &Value,
        reason: Option<&str>,
    ) -> Result<Option<Arc<Channel>>, DiscordError> {
        let request = Request::new(Method::Patch, format!("channels/{id}")).json(changes)?;
        let changed: Box<RawValue> = self.send(request.reason(reason)).await?;
        self.remember_channel(guild_id, &changed)
    }

    fn remember_channel(
        &self,
        guild_id: GuildId,
        found: &RawValue,
    ) -> Result<Option<Arc<Channel>>, DiscordError> {
        let unexpected = |error: serde_json::Error| {
            DiscordError::Unexpected("a request for a channel".to_owned(), error.to_string())
        };
        let place: InGuild = serde_json::from_str(found.get()).map_err(unexpected)?;
        if place.guild_id != Some(guild_id) {
            return Ok(None);
        }

        let channel = serde_json::from_str(found.get()).map_err(unexpected)?;

        Ok(Some(self.cache.remember_channel(guild_id, channel)))
    }
}

#[derive(Deserialize)]
struct Owned {
    owner_id: UserId,
}

#[derive(Deserialize)]
struct NewWebhook {
    id: Id<WebhookMarker>,
    token: Option<String>,
}

/// One of a server's own AutoMod rules.
#[derive(Clone, Debug, Deserialize)]
pub struct NativeRule {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub name: String,
    pub enabled: bool,
    /// 1 checks messages for keywords, and 6 members' profiles.
    pub trigger_type: u8,
    #[serde(default)]
    pub trigger_metadata: NativeTerms,
    #[serde(default)]
    pub actions: Vec<NativeAction>,
    #[serde(default)]
    pub exempt_roles: Vec<RoleId>,
    #[serde(default)]
    pub exempt_channels: Vec<ChannelId>,
}

/// What a server's own rule does.
#[derive(Clone, Copy, Debug, Deserialize)]
pub struct NativeAction {
    #[serde(rename = "type")]
    pub kind: u8,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default)]
pub struct NativeTerms {
    pub keyword_filter: Vec<String>,
    pub regex_patterns: Vec<String>,
    pub allow_list: Vec<String>,
}

impl Discord {
    pub async fn automod_rules(&self, id: GuildId) -> Result<Vec<NativeRule>, DiscordError> {
        let path = format!("guilds/{id}/auto-moderation/rules");
        self.send(Request::new(Method::Get, path)).await
    }
}

// Building a server from nothing.
impl Discord {
    /// Asks who owns a server, whatever is remembered.
    pub async fn guild_owner(&self, id: GuildId) -> Result<UserId, DiscordError> {
        let request = Request::new(Method::Get, format!("guilds/{id}"));
        Ok(self.send::<Owned>(request).await?.owner_id)
    }

    pub async fn guild_channels(&self, id: GuildId) -> Result<Vec<Channel>, DiscordError> {
        let path = format!("guilds/{id}/channels");
        self.send(Request::new(Method::Get, path)).await
    }

    pub async fn guild_roles(&self, id: GuildId) -> Result<Vec<Role>, DiscordError> {
        let path = format!("guilds/{id}/roles");
        self.send(Request::new(Method::Get, path)).await
    }

    pub async fn create_channel(
        &self,
        guild_id: GuildId,
        body: &Value,
        reason: Option<&str>,
    ) -> Result<Channel, DiscordError> {
        let path = format!("guilds/{guild_id}/channels");
        let request = Request::new(Method::Post, path).json(body)?;
        self.send(request.reason(reason)).await
    }

    pub async fn delete_channel(
        &self,
        id: ChannelId,
        reason: Option<&str>,
    ) -> Result<(), DiscordError> {
        let request = Request::new(Method::Delete, format!("channels/{id}"));
        self.send::<IgnoredAny>(request.reason(reason))
            .await
            .map(drop)
    }

    pub async fn create_role(
        &self,
        guild_id: GuildId,
        body: &Value,
        reason: Option<&str>,
    ) -> Result<Role, DiscordError> {
        let path = format!("guilds/{guild_id}/roles");
        let request = Request::new(Method::Post, path).json(body)?;
        self.send(request.reason(reason)).await
    }

    pub async fn delete_role(
        &self,
        guild_id: GuildId,
        id: RoleId,
        reason: Option<&str>,
    ) -> Result<(), DiscordError> {
        let path = format!("guilds/{guild_id}/roles/{id}");
        let request = Request::new(Method::Delete, path).reason(reason);
        self.send::<IgnoredAny>(request).await.map(drop)
    }

    /// Creates a webhook, and gets its URL. Anyone who has it can post, so it's never logged.
    pub async fn create_webhook(
        &self,
        channel_id: ChannelId,
        body: &Value,
        reason: Option<&str>,
    ) -> Result<String, DiscordError> {
        let request = Request::new(Method::Post, format!("channels/{channel_id}/webhooks"));
        let label = request.label();
        let request = request.json(body)?.reason(reason);
        let NewWebhook { id, token } = self.send(request).await?;
        let token =
            token.ok_or_else(|| DiscordError::Unexpected(label, "it has no token".to_owned()))?;
        Ok(format!("https://discord.com/api/webhooks/{id}/{token}"))
    }
}

/// The kind of entry about messages that were deleted one at a time.
pub const MESSAGE_DELETE: u16 = 72;

/// The most entries that are read.
const LIMIT: usize = 25;

/// An audit log entry about messages someone deleted.
#[derive(Clone, Debug)]
pub struct DeletionEntry {
    pub id: Id<AuditLogEntryMarker>,
    pub executor_id: Option<UserId>,
    /// Whose messages they were.
    pub author_id: UserId,
    pub channel_id: ChannelId,
    /// How many messages it's about. Discord raises this instead of adding entries.
    pub count: u64,
}

/// An entry as Discord sends it.
#[derive(Debug, Deserialize)]
pub struct RawDeletionEntry {
    id: Id<AuditLogEntryMarker>,
    action_type: u16,
    user_id: Option<UserId>,
    target_id: Option<Id<GenericMarker>>,
    options: Option<Options>,
}

#[derive(Debug, Deserialize)]
struct Options {
    channel_id: Option<ChannelId>,
    count: Option<String>,
}

impl RawDeletionEntry {
    pub fn read(self) -> Option<DeletionEntry> {
        let options = self
            .options
            .filter(|_| self.action_type == MESSAGE_DELETE)?;
        Some(DeletionEntry {
            id: self.id,
            executor_id: self.user_id,
            author_id: self.target_id?.cast(),
            channel_id: options.channel_id?,
            count: options
                .count
                .and_then(|count| count.parse().ok())
                .unwrap_or(1),
        })
    }
}

impl Discord {
    /// Gets a server's latest audit log entries about messages that were deleted.
    pub async fn deletion_entries(
        &self,
        guild_id: GuildId,
    ) -> Result<Vec<DeletionEntry>, DiscordError> {
        #[derive(Deserialize)]
        struct Log {
            audit_log_entries: Vec<RawDeletionEntry>,
        }

        let path =
            format!("guilds/{guild_id}/audit-logs?action_type={MESSAGE_DELETE}&limit={LIMIT}");
        let log: Log = self.send(Request::new(Method::Get, path)).await?;
        let entries = log.audit_log_entries.into_iter();

        Ok(entries.filter_map(RawDeletionEntry::read).collect())
    }
}

/// Who or where a server's own rule about a command is for.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PermissionTarget {
    Role,
    User,
    Channel,
}

/// A server's own rule about who may use a command, or where.
#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
pub struct CommandPermission {
    pub id: Id<GenericMarker>,
    #[serde(rename = "type", deserialize_with = "target")]
    pub target: PermissionTarget,
    #[serde(rename = "permission")]
    pub is_allowed: bool,
}

fn target<'de, D: serde::Deserializer<'de>>(input: D) -> Result<PermissionTarget, D::Error> {
    match u8::deserialize(input)? {
        1 => Ok(PermissionTarget::Role),
        2 => Ok(PermissionTarget::User),
        3 => Ok(PermissionTarget::Channel),
        other => Err(serde::de::Error::custom(format!("unknown type {other}"))),
    }
}

impl Discord {
    /// Replaces the commands registered in a server.
    ///
    /// # Returns
    ///
    /// The ID Discord gave each, by name.
    pub async fn register_commands(
        &self,
        application_id: Id<ApplicationMarker>,
        guild_id: GuildId,
        commands: &[Value],
    ) -> Result<HashMap<String, Id<CommandMarker>>, DiscordError> {
        #[derive(Deserialize)]
        struct Registered {
            id: Id<CommandMarker>,
            name: String,
        }

        let path = format!("applications/{application_id}/guilds/{guild_id}/commands");
        let request = Request::new(Method::Put, path).json(&commands)?;
        let registered: Vec<Registered> = self.send(request.impatient()).await?;

        Ok(registered
            .into_iter()
            .map(|command| (command.name, command.id))
            .collect())
    }

    /// Removes the commands registered everywhere.
    pub async fn remove_global_commands(
        &self,
        application_id: Id<ApplicationMarker>,
    ) -> Result<(), DiscordError> {
        let path = format!("applications/{application_id}/commands");
        let request = Request::new(Method::Put, path).json(&[(); 0])?;
        self.send::<serde::de::IgnoredAny>(request.impatient())
            .await
            .map(drop)
    }

    /// Gets a server's rules about who may use which command, by the command's ID. Those for
    /// every command are under the application's ID.
    pub async fn command_permissions(
        &self,
        application_id: Id<ApplicationMarker>,
        guild_id: GuildId,
    ) -> Result<HashMap<Id<GenericMarker>, Vec<CommandPermission>>, DiscordError> {
        #[derive(Deserialize)]
        struct Entry {
            id: Id<GenericMarker>,
            permissions: Vec<CommandPermission>,
        }

        let path = format!("applications/{application_id}/guilds/{guild_id}/commands/permissions");
        let entries: Vec<Entry> = self.send(Request::new(Method::Get, path)).await?;

        Ok(entries
            .into_iter()
            .map(|entry| (entry.id, entry.permissions))
            .collect())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    use crate::tests::fakes::FakeDiscord;
    fn request(path: &str) -> Request<'_> {
        Request::new(Method::Post, path.to_owned())
    }

    #[test]
    fn groups_requests_by_their_limit() {
        let endpoint = |path| request(path).endpoint().map(|endpoint| endpoint.path);
        let same = |path: &str| Some(path.to_owned());

        assert_eq!(endpoint("guilds/1/members/2"), same("guilds/1/members/id"));
        assert_eq!(endpoint("users/2?a=1"), same("users/id"));
        assert_eq!(
            endpoint("channels/1/messages/2/reactions/%F0/3"),
            same("channels/1/messages/id/reactions")
        );
        assert_eq!(
            endpoint("webhooks/1/abc/messages/2"),
            same("webhooks/1/abc/messages/id")
        );
        assert_eq!(endpoint("interactions/1/abc/callback"), None);
    }

    #[test]
    fn keeps_tokens_out_of_logs() {
        assert_eq!(
            request("webhooks/1/abc?wait=true").label(),
            "POST webhooks/1/[token]"
        );
        assert_eq!(
            request("interactions/1/abc/callback").label(),
            "POST interactions/1/[token]/callback"
        );
        assert_eq!(request("webhooks/1").label(), "POST webhooks/1");
        assert!(!request("webhooks/1").has_own_token());
    }

    #[test]
    fn encodes_like_javascript() {
        assert_eq!(encode("a b/ä'(1)"), "a%20b%2F%C3%A4'(1)");
    }

    #[tokio::test]
    async fn tries_again_and_waits_for_limits() {
        let fake = FakeDiscord::start().await;
        let cache = Arc::new(Cache::new());
        let discord = fake.client(&cache);
        let user = || serde_json::json!({ "id": "5", "username": "ada" });

        fake.answer("GET users/5", 502, serde_json::json!({}));
        fake.answer("GET users/5", 200, user());
        let found = discord
            .user(crate::lib::utils::UserId::new(5))
            .await
            .unwrap();
        assert_eq!(&*found.unwrap().username, "ada");
        assert_eq!(fake.asked().len(), 2);

        // It's known now.
        discord
            .user(crate::lib::utils::UserId::new(5))
            .await
            .unwrap();
        assert!(fake.asked().is_empty());

        let limited = vec![("retry-after", "0.3".to_owned())];
        fake.answer_with("GET users/6", (429, limited, serde_json::json!({})));
        fake.answer("GET users/6", 200, user());
        let started = Instant::now();

        // Without a bucket, everything has to wait.
        let (one, other) = tokio::join!(discord.user(crate::lib::utils::UserId::new(6)), async {
            time::sleep(Duration::from_millis(100)).await;
            discord.user(crate::lib::utils::UserId::new(7)).await
        });
        assert!(one.unwrap().is_some() && other.unwrap().is_none());
        assert!(started.elapsed() >= Duration::from_millis(300));
        let asked: Vec<_> = fake.asked().into_iter().map(|asked| asked.what).collect();
        assert_eq!(asked[0], "GET users/6");
        assert_eq!(asked.len(), 3);
    }

    #[tokio::test]
    async fn sends_files() {
        let fake = FakeDiscord::start().await;
        let discord = fake.client(&Arc::new(Cache::new()));
        let file = File {
            name: "a.txt".to_owned(),
            data: b"hello".to_vec(),
            content_type: Some("text/plain".to_owned()),
        };
        let body = repaint_responses::Object::new();
        let channel = crate::lib::utils::ChannelId::new(1);
        discord
            .create_message(channel, &body, &[file])
            .await
            .unwrap();

        let raw = &fake.asked()[0].raw;
        assert!(raw.contains("name=\"files[0]\"; filename=\"a.txt\"") && raw.contains("hello"));
        assert!(raw.contains("name=\"payload_json\""));
    }
}
