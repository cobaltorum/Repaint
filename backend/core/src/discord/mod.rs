//! Requests to Discord. Twilight's rate limiter decides when each may go, but not its HTTP client:
//! that one asks again at once when Discord limits the whole bot, and can't say that it's waiting.

mod application_commands;
mod audit_log;
mod channels;
mod error;
mod interactions;
mod members;
mod messages;
#[cfg(test)]
pub mod testing;
mod webhooks;

use std::{
    borrow::Cow,
    collections::HashMap,
    sync::{Arc, Mutex, PoisonError},
    time::{Duration, Instant},
};

use repaint_service::{log, warning};
use reqwest::{
    Response, StatusCode,
    header::{AUTHORIZATION, CONTENT_TYPE, HeaderMap, RETRY_AFTER},
    multipart::{Form, Part},
};
use serde::{Serialize, de::DeserializeOwned};
use tokio::time;
use twilight_http_ratelimiting::{Endpoint, Method, Permit, RateLimitHeaders, RateLimiter};

use crate::{
    cache::Cache,
    ids::{ChannelId, UserId},
};
pub use application_commands::{CommandPermission, PermissionTarget};
pub use audit_log::{DeletionEntry, MESSAGE_DELETE, RawDeletionEntry};
pub use error::DiscordError;
pub use interactions::EPHEMERAL;
pub use members::Ban;
pub use messages::{ReceivedMessage, SentMessage};
pub use webhooks::{Attachment, Webhook, WebhookMessage};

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

    fn at(origin: &str, token: &str, cache: Arc<Cache>) -> Result<Self, String> {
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
        .map(|byte| match is_plain(byte) {
            true => char::from(byte).to_string(),
            false => format!("%{byte:02X}"),
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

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
        let fake = testing::FakeDiscord::start().await;
        let cache = Arc::new(Cache::new());
        let discord = fake.client(&cache);
        let user = || serde_json::json!({ "id": "5", "username": "ada" });

        fake.answer("GET users/5", 502, serde_json::json!({}));
        fake.answer("GET users/5", 200, user());
        let found = discord.user(crate::ids::UserId::new(5)).await.unwrap();
        assert_eq!(&*found.unwrap().username, "ada");
        assert_eq!(fake.asked().len(), 2);
        // It's known now.
        discord.user(crate::ids::UserId::new(5)).await.unwrap();
        assert!(fake.asked().is_empty());

        let limited = vec![("retry-after", "0.3".to_owned())];
        fake.answer_with("GET users/6", (429, limited, serde_json::json!({})));
        fake.answer("GET users/6", 200, user());
        let started = Instant::now();
        // Without a bucket, everything has to wait.
        let (one, other) = tokio::join!(discord.user(crate::ids::UserId::new(6)), async {
            time::sleep(Duration::from_millis(100)).await;
            discord.user(crate::ids::UserId::new(7)).await
        });
        assert!(one.unwrap().is_some() && other.unwrap().is_none());
        assert!(started.elapsed() >= Duration::from_millis(300));
        let asked: Vec<_> = fake.asked().into_iter().map(|asked| asked.what).collect();
        assert_eq!(asked[0], "GET users/6");
        assert_eq!(asked.len(), 3);
    }

    #[tokio::test]
    async fn sends_files() {
        let fake = testing::FakeDiscord::start().await;
        let discord = fake.client(&Arc::new(Cache::new()));
        let file = File {
            name: "a.txt".to_owned(),
            data: b"hello".to_vec(),
            content_type: Some("text/plain".to_owned()),
        };
        let body = repaint_responses::Object::new();
        let channel = crate::ids::ChannelId::new(1);
        discord
            .create_message(channel, &body, &[file])
            .await
            .unwrap();
        let raw = &fake.asked()[0].raw;
        assert!(raw.contains("name=\"files[0]\"; filename=\"a.txt\"") && raw.contains("hello"));
        assert!(raw.contains("name=\"payload_json\""));
    }
}
