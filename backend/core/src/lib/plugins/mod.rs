//! The Plugin API, where other bots and apps send signals for AI Auto Moderation and follow the
//! cases those are in.

mod delivery;
mod store;

use std::{
    collections::{HashMap, hash_map::Entry},
    net::IpAddr,
    sync::Arc,
    time::Duration,
};

use diesel::{
    dsl::sql,
    pg::Pg,
    prelude::*,
    sql_types::{Bool, Text},
};
use diesel_async::RunQueryDsl;
use hyper::{
    Method, Request, StatusCode,
    body::Incoming,
    header::{
        ALLOW, AUTHORIZATION, CACHE_CONTROL, CONTENT_TYPE, HeaderName, RETRY_AFTER,
        STRICT_TRANSPORT_SECURITY, X_CONTENT_TYPE_OPTIONS,
    },
};
use jiff::Timestamp;
use repaint_config::{
    detection::{Subject, SubjectKind},
    guild::{PluginApp, is_kind_of},
    plugins::{Batch, GapReason, Kind, Manifest, Signal},
    tiers::Limit,
};
use repaint_database::tables::{
    DetectionCaseEventType, DetectionCaseStatus, DetectionCloseReason, DetectionGapReason,
    detection_case, detection_case_event, detection_case_signal, detection_signal,
};
use repaint_service::{environment, info};
use repaint_text::parse_duration;
use reqwest::Url;
use serde_json::{Value, json};
use tokio::{
    net::TcpListener,
    sync::{Semaphore, watch},
    time::timeout,
};

use store::{Authentication, Conflict, KeyParts, SecretKey};

pub use delivery::read_address;
pub use store::{Issued, Key, KeyScope, WebhookChange, hex, new_signing_secret};

use crate::{
    app::App,
    lib::{
        detection::{NewGap, NewSignal, Observation, Producer, SignalResult, plugin_status},
        error_log::{Problem, Report},
        handling::{Failure, Place},
        http::{self, Answer, BodyError, Minutes, header, listen, read_body},
        settings::GuildSettings,
        utils::GuildId,
        variables::iso,
    },
};

const MAX_BODY_BYTES: usize = 64 * 1_024;

/// How many calls are worked on at the same time. They come from anyone, so they never use more
/// than half of the database's connections.
const MAX_AT_ONCE: usize = 5;

/// How long a call may take, waiting for its turn included.
const CALL_TIMEOUT: Duration = Duration::from_secs(15);

/// The most cases in one answer.
const CASES_PER_PAGE: i64 = 100;
/// The most of an app's own keys listed with a case.
const MAX_CASE_KEYS: usize = 50;

pub struct Plugins {
    settings: Settings,
    secret_key: Option<SecretKey>,
    addresses: Minutes<IpAddr>,
    keys: Minutes<(GuildId, String)>,
    servers: Minutes<GuildId>,
    room: Semaphore,
}

/// How the API is reached.
struct Settings {
    port: u16,
    /// How many proxies in front of it add to X-Forwarded-For.
    trusted_proxies: usize,
    /// The header that holds only the caller's address, if something in front sets one.
    address_header: Option<String>,
    /// The most calls from one address in a minute.
    address_limit: i64,
}

impl Plugins {
    pub fn from_environment() -> Result<Self, String> {
        let header = environment::text("API_ADDRESS_HEADER").map(|name| name.to_lowercase());
        let proxies = environment::number("API_TRUSTED_PROXIES", 1, 0, 5)?;
        let limit = environment::number("API_ADDRESS_LIMIT", 1_200, 1, 1_000_000)?;

        Ok(Self {
            settings: Settings {
                port: http::port("API_PORT", 3004)?,
                trusted_proxies: proxies as usize,
                address_header: header,
                address_limit: limit as i64,
            },
            secret_key: SecretKey::from_environment(),
            addresses: Minutes::default(),
            keys: Minutes::default(),
            servers: Minutes::default(),
            room: Semaphore::new(MAX_AT_ONCE),
        })
    }

    /// The key that webhook secrets are kept under, if there's one.
    pub fn secret_key(&self) -> Option<&SecretKey> {
        self.secret_key.as_ref()
    }
}

/// Answers plugin apps until it's told to stop.
pub async fn serve(app: Arc<App>, stopping: watch::Receiver<bool>) -> Result<(), String> {
    let port = app.plugins.settings.port;
    let listener = listen(port).await?;
    info!("Answering plugin apps on port {port}.");
    serve_on(app, listener, stopping).await;
    Ok(())
}

pub async fn serve_on(app: Arc<App>, listener: TcpListener, stopping: watch::Receiver<bool>) {
    let handle = move |request, caller| {
        let app = Arc::clone(&app);
        async move {
            let answer = app
                .answer_plugin(request, caller)
                .await
                .unwrap_or_else(|refused| refused);
            answer
                .with(CACHE_CONTROL, "no-store")
                .with(X_CONTENT_TYPE_OPTIONS, "nosniff")
                // Browsers ignore it without TLS.
                .with(STRICT_TRANSPORT_SECURITY, "max-age=31536000")
        }
    };

    http::serve(listener, stopping, handle).await;
}

// What calls are refused for.

#[derive(Clone, Copy, Debug)]
enum Refusal {
    Unauthorized,
    NotConnected,
    RateLimited,
    Invalid,
    Conflict,
    TooLarge,
    NotFound,
    MethodNotAllowed,
    Unavailable,
}

impl Refusal {
    fn describe(self) -> (StatusCode, &'static str, &'static str) {
        match self {
            Self::Unauthorized => (
                StatusCode::UNAUTHORIZED,
                "unauthorized",
                "The key isn't valid.",
            ),
            Self::NotConnected => (
                StatusCode::FORBIDDEN,
                "not_connected",
                "The server no longer has this key's app connected.",
            ),
            Self::RateLimited => (
                StatusCode::TOO_MANY_REQUESTS,
                "rate_limited",
                "Too many requests this minute.",
            ),
            Self::Invalid => (
                StatusCode::BAD_REQUEST,
                "invalid",
                "The request isn't what this call takes.",
            ),
            Self::Conflict => (
                StatusCode::CONFLICT,
                "conflict",
                "The manifest conflicts with what was declared before.",
            ),
            Self::TooLarge => (
                StatusCode::PAYLOAD_TOO_LARGE,
                "too_large",
                "The request body is too large.",
            ),
            Self::NotFound => (StatusCode::NOT_FOUND, "not_found", "There's no such call."),
            Self::MethodNotAllowed => (
                StatusCode::METHOD_NOT_ALLOWED,
                "method_not_allowed",
                "This call doesn't take that method.",
            ),
            Self::Unavailable => (
                StatusCode::SERVICE_UNAVAILABLE,
                "unavailable",
                "Repaint can't answer just now. Try again.",
            ),
        }
    }

    fn answer(self) -> Answer {
        self.explain(json!({}))
    }

    /// The same, with more about what's wrong.
    fn explain(self, more: Value) -> Answer {
        let (status, code, message) = self.describe();
        let mut error = json!({ "code": code, "message": message });
        if let (Some(error), Value::Object(more)) = (error.as_object_mut(), more) {
            error.extend(more);
        }
        Answer::json(status, &json!({ "error": error }))
    }
}

fn invalid<Problem: Into<Value>>(problems: Vec<Problem>) -> Answer {
    Refusal::Invalid.explain(
        json!({ "problems": problems.into_iter().map(Into::into).collect::<Vec<Value>>() }),
    )
}

fn okay(body: &Value) -> Answer {
    Answer::json(StatusCode::OK, body)
}

// Calls.

enum Call {
    Me,
    Heartbeat,
    /// The cases that changed after a place in the list.
    Cases(Option<(i64, i32)>),
    Case(i32),
    Manifest(Value),
    Signals(Batch),
}

/// How much of its limit a caller has left.
#[derive(Clone, Copy, Debug, PartialEq)]
struct Rate {
    limit: i64,
    remaining: i64,
    /// How many seconds until it starts over.
    reset: i64,
}

impl Rate {
    fn on(self, answer: Answer) -> Answer {
        answer
            .with(HeaderName::from_static("ratelimit-limit"), self.limit)
            .with(
                HeaderName::from_static("ratelimit-remaining"),
                self.remaining,
            )
            .with(HeaderName::from_static("ratelimit-reset"), self.reset)
    }
}

/// A caller that may go ahead.
struct Admitted<'a> {
    settings: &'a Arc<GuildSettings>,
    app: &'a PluginApp,
    key: &'a Key,
}

/// The caller's address, from the end of the list that proxies add to.
fn caller_address(forwarded: Option<&str>, connection: IpAddr, trusted_proxies: usize) -> IpAddr {
    let entries: Vec<&str> = forwarded.unwrap_or_default().split(',').collect();
    let claimed = match trusted_proxies {
        0 => None,
        proxies => entries
            .len()
            .checked_sub(proxies)
            .map(|index| entries[index]),
    };

    let claimed = claimed.and_then(|claimed| claimed.trim().parse().ok());

    claimed.unwrap_or(connection)
}

fn is_json(content_type: Option<&str>) -> bool {
    let kind = content_type.unwrap_or_default().split(';').next();
    kind.is_some_and(|kind| kind.trim().eq_ignore_ascii_case("application/json"))
}

/// Reads a place in the list of cases: the time of the last one in milliseconds, and its ID.
fn read_place(after: &str) -> Option<(i64, i32)> {
    let (at, id) = after.split_once('.')?;
    let is_number = |text: &str, most| {
        (1..=most).contains(&text.len()) && text.bytes().all(|byte| byte.is_ascii_digit())
    };
    if !is_number(at, 13) || !is_number(id, 10) {
        return None;
    }

    let id: i64 = id.parse().ok()?;

    Some((at.parse().ok()?, id.min(i32::MAX.into()) as i32))
}

impl App {
    async fn answer_plugin(
        self: &Arc<Self>,
        request: Request<Incoming>,
        connection: IpAddr,
    ) -> Result<Answer, Answer> {
        let url = request.uri().to_string();
        let url = Url::options()
            .base_url(Url::parse("http://api").ok().as_ref())
            .parse(&url)
            .map_err(|_| Refusal::NotFound.answer())?;
        let path = url.path().to_owned();
        if path == "/health" {
            return Ok(okay(&json!({ "ok": true })));
        }

        let settings = &self.plugins.settings;
        let (name, proxies) = match &settings.address_header {
            // It holds the caller's address alone, whatever is in front.
            Some(name) => (name.as_str(), 1),
            None => ("x-forwarded-for", settings.trusted_proxies),
        };
        let address = caller_address(header(&request, name).as_deref(), connection, proxies);
        if self.plugins.addresses.count(address) > settings.address_limit {
            return Err(Refusal::RateLimited.answer().with(RETRY_AFTER, 60));
        }

        let case_id = path.strip_prefix("/v1/cases/").filter(|id| {
            (1..=10).contains(&id.len()) && id.bytes().all(|byte| byte.is_ascii_digit())
        });
        let expected = match path.as_str() {
            "/v1/me" | "/v1/cases" => Method::GET,
            "/v1/manifest" => Method::PUT,
            "/v1/signals" | "/v1/heartbeat" => Method::POST,
            _ if case_id.is_some() => Method::GET,
            _ => return Err(Refusal::NotFound.answer()),
        };
        if *request.method() != expected {
            return Err(Refusal::MethodNotAllowed.answer().with(ALLOW, expected));
        }

        let key = header(&request, AUTHORIZATION.as_str());
        let key = key.as_deref().and_then(|key| key.strip_prefix("Bearer "));
        let Some(key) = key.and_then(KeyParts::read) else {
            return Err(Refusal::Unauthorized.answer());
        };

        let call = match (path.as_str(), case_id) {
            (_, Some(id)) => {
                let id = id.parse().ok().filter(|id| *id > 0);
                Call::Case(id.ok_or_else(|| Refusal::NotFound.answer())?)
            }
            ("/v1/cases", _) => {
                let after = url.query_pairs().find(|(name, _)| name == "after");
                let after = after.map(|(_, after)| {
                    read_place(&after)
                        .ok_or_else(|| invalid(vec!["Pass after as a previous answer's next."]))
                });
                Call::Cases(after.transpose()?)
            }
            ("/v1/me", _) => Call::Me,
            ("/v1/heartbeat", _) => Call::Heartbeat,
            _ => {
                let content_type = header(&request, CONTENT_TYPE.as_str());
                let sent = match read_body(request.into_body(), MAX_BODY_BYTES).await {
                    Ok(sent) => sent,
                    Err(BodyError::TooLarge) => {
                        return Err(Refusal::TooLarge.answer().closing());
                    }
                    Err(BodyError::Broken) => {
                        return Err(invalid(vec!["Send the body as JSON."]).closing());
                    }
                };

                let sent: Option<Value> = serde_json::from_slice(&sent).ok();
                let Some(sent) = sent.filter(|_| is_json(content_type.as_deref())) else {
                    return Err(invalid(vec!["Send the body as JSON."]));
                };

                match path.as_str() {
                    "/v1/signals" => Call::Signals(Batch::from_app(sent).map_err(invalid)?),
                    _ => Call::Manifest(sent),
                }
            }
        };

        // It goes on when the caller hangs up, so nothing stops halfway.
        let app = Arc::clone(self);
        let guild_id = key.guild_id;
        let working = self.tasks.spawn(async move {
            let _room = app.plugins.room.acquire().await;
            app.take_call(&key, address, call).await
        });
        let failure = match timeout(CALL_TIMEOUT, working).await {
            Ok(Ok(Ok(answer))) => return Ok(answer),
            Ok(Ok(Err(failure))) => failure,
            Ok(Err(crash)) => Failure::Other(crash.to_string()),
            Err(_) => Failure::Other("it took too long".to_owned()),
        };

        self.report(&failure, "Answer a plugin app.", Place::server(guild_id));

        Err(Refusal::Unavailable.answer())
    }

    /// Lets a caller in, unless its key, its app or its limit are against it.
    async fn take_call(
        self: &Arc<Self>,
        sent: &KeyParts,
        address: IpAddr,
        call: Call,
    ) -> Result<Answer, Failure> {
        let guild_id = sent.guild_id;
        let report = |problem, operation: &str| {
            self.errors
                .record(Report::new(guild_id, problem, operation));
        };
        let key = match self.authenticate_plugin(sent, &address.to_string()).await? {
            Authentication::Works(key) => key,
            Authentication::Unknown => return Ok(Refusal::Unauthorized.answer()),
            Authentication::Dead(key) => {
                // Only someone who has the secret gets here.
                let operation = format!("Use the plugin key \"{}\" of {}.", key.name, key.app_id);
                report(Problem::PluginKeyDead, &operation);
                return Ok(Refusal::Unauthorized.answer());
            }
        };

        if self.cache.guild(guild_id).is_none() {
            return Ok(Refusal::Unauthorized.answer());
        }

        let settings = self.settings.guild(guild_id).await?;
        let detection = &settings.data.detection;
        let app = detection
            .running_apps(&settings.plan.limits)
            .find(|app| app.id == key.app_id);
        let is_registered = |app: &&PluginApp| {
            let registered = &self.detecting.plugins.apps;
            app.id.starts_with("own.") || registered.iter().any(|known| known.id == app.id)
        };
        let Some(app) = app.filter(is_registered) else {
            return Ok(Refusal::NotConnected.answer());
        };

        let rate = match self.count_call(&settings, &key) {
            Ok(rate) => rate,
            Err(rate) => {
                let operation = format!("Take calls from the plugin app {}.", app.id);
                report(Problem::PluginRateLimited, &operation);
                let refused = Refusal::RateLimited.answer().with(RETRY_AFTER, rate.reset);
                return Ok(rate.on(refused));
            }
        };

        let caller = Admitted {
            settings: &settings,
            app,
            key: &key,
        };
        let answer = match call {
            Call::Me => self.describe_caller(&caller).await?,
            Call::Heartbeat => {
                self.hear_plugin(guild_id, &app.id, (0, 0)).await?;
                okay(&json!({ "heard": true }))
            }
            Call::Cases(after) => okay(&self.plugin_cases(guild_id, &app.id, after).await?),
            Call::Case(id) => match self.plugin_case(guild_id, &app.id, id).await? {
                Some(case) => okay(&case),
                None => Refusal::NotFound.answer(),
            },
            Call::Manifest(manifest) => self.take_manifest(&caller, manifest).await?,
            Call::Signals(batch) => okay(&self.take_batch(&caller, &batch).await?),
        };

        Ok(rate.on(answer))
    }

    /// Counts a call against its key's limit and the server's. One that's past its key's limit
    /// takes nothing from the server's.
    fn count_call(&self, settings: &GuildSettings, key: &Key) -> Result<Rate, Rate> {
        let reset = 60 - Timestamp::now().as_second().rem_euclid(60);
        let of_server = settings.limit(Limit::ApiRequestsPerMinute);
        let of_key = key
            .requests_per_minute
            .map_or(of_server, i64::from)
            .min(of_server);
        let used = self.plugins.keys.count((settings.id, key.id.clone()));
        let rate = |limit, remaining| Rate {
            limit,
            remaining,
            reset,
        };
        if used > of_key {
            return Err(rate(of_key, 0));
        }

        let used_by_all = self.plugins.servers.count(settings.id);
        if used_by_all > of_server {
            return Err(rate(of_server, 0));
        }

        let left = of_key - used;
        let left_for_all = of_server - used_by_all;

        Ok(if left <= left_for_all {
            rate(of_key, left)
        } else {
            rate(of_server, left_for_all)
        })
    }

    async fn describe_caller(&self, caller: &Admitted<'_>) -> Result<Answer, Failure> {
        let Admitted { settings, app, key } = caller;
        let declared = self.plugin_kinds(settings.id, &app.id).await?;
        let kinds = declared.iter().map(|kind| {
            let on = app.kinds.iter().find(|on| on.kind == kind.kind);
            json!({
                "kind": kind.kind,
                "version": kind.version,
                "on": on.is_some(),
                "allowed": key.can_send(&kind.kind),
                // It counts for as long as the server says, whatever the app declared.
                "expiresAfterMs": on.and_then(|on| parse_duration(&on.expires_after)),
            })
        });

        Ok(okay(&json!({
            "server": settings.id.to_string(),
            "app": app.id,
            "key": { "id": key.id, "name": key.name, "expiresAt": key.expires_at.map(iso) },
            "detection": settings.data.detection.enabled,
            "kinds": kinds.collect::<Vec<_>>(),
        })))
    }

    async fn take_manifest(
        &self,
        caller: &Admitted<'_>,
        manifest: Value,
    ) -> Result<Answer, Failure> {
        let guild_id = caller.settings.id;
        let app_id = &caller.app.id;
        let manifest = match Manifest::from_app(app_id, manifest) {
            Ok(manifest) => manifest,
            Err(problems) => return Ok(invalid(problems)),
        };
        let declared = self
            .declare_plugin_kinds(guild_id, app_id, &manifest)
            .await?;

        Ok(match declared {
            Ok(()) => okay(&json!({ "declared": true })),
            Err((kind, conflict)) => {
                let problem = match conflict {
                    Conflict::Older => "A newer version of this kind was declared.",
                    Conflict::Changed => "A changed kind needs a higher version.",
                };
                Refusal::Conflict.explain(json!({ "problems": [problem], "kind": kind }))
            }
        })
    }

    // Signals.

    async fn take_batch(
        self: &Arc<Self>,
        caller: &Admitted<'_>,
        batch: &Batch,
    ) -> Result<Value, Failure> {
        let settings = caller.settings;
        let app = caller.app;
        let mut declared = HashMap::new();
        let mut observation = Observation::default();
        let mut refusals = Vec::with_capacity(batch.signals.len());
        for sent in &batch.signals {
            let refusal = match self.read_signal(caller, sent, &mut declared).await? {
                Ok(signal) => {
                    observation.signals.push(signal);
                    None
                }
                Err(reason) => Some(reason),
            };
            refusals.push(refusal);
        }

        observation.gaps = batch
            .gaps
            .iter()
            .map(|gap| NewGap {
                input: gap_input(&app.id, gap.input.as_deref()),
                reason: gap_reason(gap.reason),
                subject: member(&gap.member),
                observed_at: time(gap.observed_at.as_deref()),
            })
            .collect();

        // It's heard before anything is stored, so a case its own signal opens doesn't call it
        // quiet.
        self.hear_plugin(settings.id, &app.id, (0, 0)).await?;
        let has_any = !observation.signals.is_empty() || !observation.gaps.is_empty();
        let done = if settings.data.detection.enabled && has_any {
            let producer = Producer::Plugin(app.id.clone());
            Some(
                self.submit_signals(settings, &producer, &observation)
                    .await?,
            )
        } else {
            None
        };

        let mut results = done.iter().flat_map(|done| &done.signals);
        let mut accepted = 0;
        let mut refused = 0;
        let signals: Vec<Value> = batch
            .signals
            .iter()
            .zip(refusals)
            .map(|(sent, refusal)| {
                let result = match &refusal {
                    Some(reason) => ("rejected", Some(reason.as_str())),
                    None => match results.next() {
                        None | Some(SignalResult::Disabled) => ("disabled", None),
                        Some(SignalResult::Duplicate(_)) => ("duplicate", None),
                        Some(SignalResult::Refused) => ("refused", None),
                        Some(SignalResult::Rejected(reason)) => ("rejected", Some(*reason)),
                        Some(_) => ("stored", None),
                    },
                };

                match result.0 {
                    "stored" => accepted += 1,
                    "rejected" | "refused" => refused += 1,
                    _ => {}
                }

                match result {
                    (status, None) => json!({ "key": sent.key, "status": status }),
                    (status, Some(reason)) => {
                        json!({ "key": sent.key, "status": status, "reason": reason })
                    }
                }
            })
            .collect();

        self.hear_plugin(settings.id, &app.id, (accepted, refused))
            .await?;
        let gaps = done.map_or(0, |done| observation.gaps.len() - done.rejected_gaps);

        Ok(json!({ "signals": signals, "gaps": gaps }))
    }

    /// Checks a signal against what its app declared and what the server turned on.
    async fn read_signal<'a>(
        &self,
        caller: &Admitted<'_>,
        sent: &'a Signal,
        declared: &mut HashMap<(&'a str, i32), Option<Kind>>,
    ) -> Result<Result<NewSignal, String>, Failure> {
        let Admitted { settings, app, key } = caller;
        let refused = |reason: &str| Ok(Err(reason.to_owned()));
        if !is_kind_of(&app.id, &sent.kind) {
            return refused("That kind isn't this app's.");
        }
        if !key.can_send(&sent.kind) {
            return refused("This key may not send that kind.");
        }
        if !app.kinds.iter().any(|kind| kind.kind == sent.kind) {
            return refused("The server hasn't turned that kind on.");
        }

        let version = (sent.kind.as_str(), sent.version);
        let kind = match declared.entry(version) {
            Entry::Occupied(known) => known.into_mut(),
            Entry::Vacant(unknown) => {
                let found = self.accepted_kind(settings.id, &app.id, version).await?;
                unknown.insert(found)
            }
        };
        let Some(kind) = kind else {
            return refused("That version of the kind isn't declared, or is too old.");
        };

        let evidence = match kind.read_evidence(&sent.evidence) {
            Ok(evidence) => evidence,
            Err(field) => {
                let reason = format!("The evidence doesn't match the kind at {field}.");
                return Ok(Err(reason));
            }
        };

        let gaps = sent.gaps.iter().map(|gap| {
            let input = gap_input(&app.id, gap.input.as_deref());
            (input, gap_reason(gap.reason))
        });
        let related = sent.related.iter();

        Ok(Ok(NewSignal {
            related: related
                .map(|id| (SubjectKind::Member, id.clone()))
                .collect(),
            evidence: evidence.evidence,
            content: evidence.content,
            observed_at: time(sent.observed_at.as_deref()),
            expires_at: time(sent.expires_at.as_deref()),
            idempotency_key: Some(sent.key.clone()),
            kind_version: Some(sent.version),
            gaps: gaps.collect(),
            ..NewSignal::new(&sent.kind, member(&sent.member), sent.confidence)
        }))
    }

    // Cases.

    /// Lists the cases that hold an app's signals, those that changed longest ago first.
    async fn plugin_cases(
        &self,
        guild_id: GuildId,
        app_id: &str,
        after: Option<(i64, i32)>,
    ) -> Result<Value, Failure> {
        use detection_case as case;

        let mut query = cases_of(guild_id, app_id)
            .order((case::updated_at, case::id))
            .limit(CASES_PER_PAGE);
        if let Some((at, id)) = after {
            let since = Timestamp::from_millisecond(at).unwrap_or(Timestamp::MAX);
            let later = case::updated_at.eq(since).and(case::id.gt(id));
            query = query.filter(case::updated_at.gt(since).or(later));
        }

        let mut connection = self.database.get().await?;
        let query = query.select(CaseRow::as_select());
        let rows: Vec<CaseRow> = query.load(&mut connection).await?;
        drop(connection);

        let next = match rows.last() {
            Some(last) => Some((last.updated_at.as_millisecond(), last.id)),
            None => after,
        };

        Ok(json!({
            "cases": self.describe_plugin_cases(guild_id, app_id, &rows).await?,
            "next": next.map(|(at, id)| format!("{at}.{id}")),
        }))
    }

    async fn plugin_case(
        &self,
        guild_id: GuildId,
        app_id: &str,
        id: i32,
    ) -> Result<Option<Value>, Failure> {
        let mut connection = self.database.get().await?;
        let rows: Vec<CaseRow> = cases_of(guild_id, app_id)
            .filter(detection_case::id.eq(id))
            .select(CaseRow::as_select())
            .load(&mut connection)
            .await?;
        drop(connection);

        Ok(self
            .describe_plugin_cases(guild_id, app_id, &rows)
            .await?
            .pop())
    }

    async fn describe_plugin_cases(
        &self,
        guild_id: GuildId,
        app_id: &str,
        rows: &[CaseRow],
    ) -> Result<Vec<Value>, Failure> {
        use detection_case_event as event;
        use detection_case_signal as link;
        use detection_signal as signal;

        if rows.is_empty() {
            return Ok(Vec::new());
        }

        let guild_id = guild_id.to_string();
        let ids: Vec<i32> = rows.iter().map(|row| row.id).collect();

        let mut connection = self.database.get().await?;
        let links: Vec<(i32, Option<String>)> = link::table
            .inner_join(
                signal::table.on(signal::guild_id
                    .eq(link::guild_id)
                    .and(signal::id.eq(link::signal_id))),
            )
            .filter(link::guild_id.eq(&guild_id))
            .filter(link::case_id.eq_any(&ids))
            .filter(signal::plugin_app_id.eq(app_id))
            .order(signal::id)
            .select((link::case_id, signal::idempotency_key))
            .load(&mut connection)
            .await?;

        let moves: Vec<(i32, Value)> = event::table
            .filter(event::guild_id.eq(&guild_id))
            .filter(event::case_id.eq_any(&ids))
            .filter(event::type_.eq(DetectionCaseEventType::Moved))
            .select((event::case_id, event::data))
            .load(&mut connection)
            .await?;

        let moves: HashMap<i32, i64> = moves
            .iter()
            .filter_map(|(id, data)| Some((*id, data["to_case"].as_i64()?)))
            .collect();

        let cases = rows.iter().map(|row| {
            let own = links.iter().filter(|(case_id, _)| *case_id == row.id);
            let mut keys: Vec<_> = own.filter_map(|(_, key)| key.as_ref()).collect();
            let has_more = keys.len() > MAX_CASE_KEYS;
            keys.truncate(MAX_CASE_KEYS);
            let mut case = json!({
                "case": row.id,
                "member": row.member_id,
                "status": plugin_status(row.status, row.close_reason),
                "updated_at": iso(row.updated_at),
            });

            if let Some(to) = moves.get(&row.id) {
                case["to"] = json!(to);
            }

            case["keys"] = json!(keys);

            if has_more {
                case["more"] = json!(true);
            }

            case
        });

        Ok(cases.collect())
    }
}

/// What apps learn of a case.
#[derive(Queryable, Selectable)]
#[diesel(table_name = detection_case)]
struct CaseRow {
    id: i32,
    member_id: Option<String>,
    status: DetectionCaseStatus,
    close_reason: Option<DetectionCloseReason>,
    updated_at: Timestamp,
}

/// The cases that hold a signal of an app.
fn cases_of(guild_id: GuildId, app_id: &str) -> detection_case::BoxedQuery<'static, Pg> {
    // Diesel has no subqueries that join tables.
    let holds_own = sql::<Bool>(
        r#"EXISTS (SELECT FROM "DetectionCaseSignal" "link"
            JOIN "DetectionSignal" "signal" ON "signal"."guild_id" = "link"."guild_id"
                AND "signal"."id" = "link"."signal_id"
            WHERE "link"."guild_id" = "DetectionCase"."guild_id"
                AND "link"."case_id" = "DetectionCase"."id"
                AND "signal"."plugin_app_id" = "#,
    );

    detection_case::table
        .into_boxed()
        .filter(detection_case::guild_id.eq(guild_id.to_string()))
        .filter(holds_own.bind::<Text, _>(app_id.to_owned()).sql(")"))
}

fn member(id: &str) -> Subject {
    Subject {
        kind: SubjectKind::Member,
        id: id.to_owned(),
        member_id: Some(id.to_owned()),
    }
}

/// Names what wasn't checked, for the case's history.
fn gap_input(app_id: &str, input: Option<&str>) -> String {
    match input {
        Some(input) => format!("plugin.{app_id}.{input}"),
        None => format!("plugin.{app_id}"),
    }
}

fn gap_reason(reason: GapReason) -> DetectionGapReason {
    match reason {
        GapReason::Timeout => DetectionGapReason::Timeout,
        GapReason::Unavailable => DetectionGapReason::Unavailable,
        GapReason::Unsupported => DetectionGapReason::Unsupported,
        GapReason::OverBudget => DetectionGapReason::OverBudget,
        GapReason::MissingPermission => DetectionGapReason::MissingPermission,
        GapReason::Failed => DetectionGapReason::Failed,
    }
}

fn time(sent: Option<&str>) -> Option<Timestamp> {
    sent.and_then(|sent| sent.parse().ok())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_callers() {
        let proxy: IpAddr = "10.0.0.1".parse().unwrap();
        let find = |forwarded, proxies| caller_address(forwarded, proxy, proxies).to_string();
        assert_eq!(find(Some("1.1.1.1, 2.2.2.2"), 1), "2.2.2.2");
        assert_eq!(find(Some("1.1.1.1, 2.2.2.2"), 2), "1.1.1.1");
        assert_eq!(find(Some("1.1.1.1"), 2), "10.0.0.1");
        assert_eq!(find(Some("1.1.1.1"), 0), "10.0.0.1");
        assert_eq!(find(Some("unknown"), 1), "10.0.0.1");
        assert_eq!(find(None, 1), "10.0.0.1");
    }

    #[test]
    fn reads_what_was_sent() {
        assert_eq!(
            read_place("1767225600000.12"),
            Some((1_767_225_600_000, 12))
        );
        assert_eq!(read_place("12"), None);
        assert_eq!(read_place("+1.2"), None);
        assert!(is_json(Some("application/json; charset=utf-8")));
        assert!(!is_json(Some("text/plain")) && !is_json(None));

        // Seconds can be left out.
        let whole = time(Some("2026-01-01T00:00:00Z"));
        assert!(whole.is_some());
        assert_eq!(time(Some("2026-01-01T01:00+01:00")), whole);
    }
}
