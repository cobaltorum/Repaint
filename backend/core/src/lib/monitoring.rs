//! Where logs go besides the console: every line to Axiom, and errors and crashes to Sentry. Each
//! is only used once it's set up.

use std::{mem, sync::Arc, sync::Mutex, time::Duration};

use repaint_service::{
    environment,
    log::{self, Level, Line, Outage, hide_webhook_tokens},
    warning,
};
use sentry::{
    ClientInitGuard, ClientOptions,
    protocol::{Event, Uuid},
    types::Dsn,
};
use serde_json::{Value, json};
use tokio::time;

use crate::lib::utils::lock;

/// How often lines are sent to Axiom.
const SEND_EVERY: Duration = Duration::from_secs(1);

const TIMEOUT: Duration = Duration::from_secs(5);

/// The most lines that wait to be sent. While Axiom is down, newer ones are left out.
const MAX_WAITING: usize = 10_000;

pub struct Monitoring {
    axiom: Option<Arc<Axiom>>,
    /// Sends what's left once it's dropped.
    _sentry: Option<ClientInitGuard>,
}

impl Monitoring {
    /// Starts passing on what's logged. Call it before other threads start, so that Sentry hears
    /// of what goes wrong in them.
    ///
    /// # Errors
    ///
    /// Returns an error when something is set up wrong.
    pub fn start() -> Result<Self, String> {
        let sentry = match environment::text("SENTRY_DSN") {
            Some(dsn) => {
                // What's wrong with it could quote it.
                dsn.parse::<Dsn>().map_err(|_| "SENTRY_DSN isn't a DSN.")?;
                let options = ClientOptions::new()
                    .dsn(&dsn)
                    .before_send(|event| without_tokens(&event));
                Some(sentry::init(options))
            }
            None => None,
        };

        let axiom = environment::text("AXIOM_API_KEY")
            .zip(environment::text("AXIOM_DATASET"))
            .map(|(key, dataset)| {
                let url = format!("https://api.axiom.co/v1/datasets/{dataset}/ingest");
                Axiom::new(url, key).map(Arc::new)
            })
            .transpose()?;

        let own = axiom.clone();
        let has_sentry = sentry.is_some();
        if own.is_some() || has_sentry {
            log::listen(move |line| {
                if let Some(axiom) = &own {
                    axiom.add(line);
                }
                if has_sentry && line.level == Level::Error {
                    sentry::capture_event(describe(line));
                }
            });
        }

        Ok(Self {
            axiom,
            _sentry: sentry,
        })
    }

    /// Sends lines to Axiom for as long as the program runs.
    pub async fn run(&self) {
        let Some(axiom) = &self.axiom else {
            return;
        };
        loop {
            time::sleep(SEND_EVERY).await;
            axiom.send().await;
        }
    }

    /// Sends the lines that are left.
    pub async fn flush(&self) {
        if let Some(axiom) = &self.axiom {
            axiom.send().await;
        }
    }
}

/// Makes a Sentry event of an error.
fn describe(line: &Line<'_>) -> Event<'static> {
    // Otherwise every ID or count in a message would make it a problem of its own.
    let kind: String = line
        .message
        .chars()
        .filter(|character| !character.is_ascii_digit())
        .collect();
    let id = line.id.and_then(|id| id.parse().ok());
    Event {
        event_id: id.unwrap_or_else(Uuid::new_v4),
        level: sentry::Level::Error,
        message: Some(line.message.to_owned()),
        fingerprint: vec![kind.into()].into(),
        ..Event::default()
    }
}

/// Takes webhooks' tokens out of an event. A crash doesn't go through the log, which does so too.
fn without_tokens(event: &Event<'static>) -> Option<Event<'static>> {
    let text = serde_json::to_string(event).ok()?;
    serde_json::from_str(&hide_webhook_tokens(&text)).ok()
}

struct Axiom {
    http: reqwest::Client,
    url: String,
    key: String,
    waiting: Mutex<Vec<Value>>,
    /// Held while sending, so stopping waits for what's on its way.
    outage: tokio::sync::Mutex<Outage>,
}

impl Axiom {
    fn new(url: String, key: String) -> Result<Self, String> {
        let http = reqwest::Client::builder()
            .timeout(TIMEOUT)
            .build()
            .map_err(|error| format!("The HTTP client can't start: {error}."))?;
        Ok(Self {
            http,
            url,
            key,
            waiting: Mutex::default(),
            outage: tokio::sync::Mutex::new(Outage::new("trying again every second")),
        })
    }

    fn add(&self, line: &Line<'_>) {
        let mut waiting = lock(&self.waiting);
        if waiting.len() >= MAX_WAITING {
            return;
        }

        let level = match line.level {
            Level::Info => "info",
            Level::Warn => "warn",
            Level::Error => "error",
        };
        waiting.push(json!({
            "_time": log::timestamp(line.time), "service": "repaint", "level": level,
            "msg": line.message, "sentryId": line.id,
        }));
    }

    async fn send(&self) {
        let mut outage = self.outage.lock().await;
        let lines = mem::take(&mut *lock(&self.waiting));
        if lines.is_empty() {
            return;
        }

        let request = self.http.post(&self.url).bearer_auth(&self.key);
        let sent = request.json(&lines).send().await;
        let sent = sent.and_then(|response| response.error_for_status());
        let Err(error) = sent else {
            outage.recover();
            return;
        };

        // Lines that Axiom refuses would be refused again.
        let is_refused = error
            .status()
            .is_some_and(|status| status.is_client_error() && status != 429);
        if !is_refused {
            lock(&self.waiting).splice(0..0, lines);
        }

        if let Some(progress) = outage.fail() {
            let error = error.without_url();
            warning!("Logs can't be sent to Axiom ({error}); {progress}.");
        }
    }
}

#[cfg(test)]
mod tests {
    use std::time::{SystemTime, UNIX_EPOCH};

    use super::*;
    use crate::tests::fakes::FakeDiscord;

    fn line(message: &str) -> Line<'_> {
        Line {
            time: UNIX_EPOCH,
            level: Level::Error,
            message,
            id: Some("0123456789abcdef0123456789abcdef"),
        }
    }

    #[tokio::test]
    async fn sends_lines_again_after_an_outage_but_not_refused_ones() {
        let server = FakeDiscord::start().await;
        let axiom = Axiom::new(format!("{}/ingest", server.address), "key".to_owned()).unwrap();

        for status in [500, 200, 400, 200] {
            server.answer("POST ingest", status, json!({}));
        }

        axiom.add(&line("one"));
        axiom.send().await;
        axiom.add(&line("two"));
        axiom.send().await;
        axiom.add(&line("three"));
        axiom.send().await;
        axiom.send().await;

        let asked = server.asked();
        let messages: Vec<Vec<_>> = asked
            .iter()
            .map(|asked| {
                let lines = asked.body.as_array().unwrap().iter();
                lines.map(|line| line["msg"].as_str().unwrap()).collect()
            })
            .collect();

        assert_eq!(messages, [vec!["one"], vec!["one", "two"], vec!["three"]]);
        assert_eq!(asked[0].headers["authorization"], "Bearer key");
        assert_eq!(asked[0].body[0]["_time"], "1970-01-01T00:00:00.000Z");
    }

    #[test]
    fn describes_errors_by_what_they_have_in_common() {
        let event = describe(&line("Server 1 failed"));
        assert_eq!(
            event.event_id.simple().to_string(),
            "0123456789abcdef0123456789abcdef"
        );
        assert_eq!(
            event.fingerprint,
            describe(&line("Server 23 failed")).fingerprint
        );

        let secret = "at https://discord.com/api/webhooks/500000000000000001/secret";
        let event = without_tokens(&Event {
            message: Some(secret.to_owned()),
            timestamp: SystemTime::now(),
            ..Event::default()
        });
        let message = event.unwrap().message.unwrap();
        assert!(message.ends_with("/[REDACTED]"), "{message}");
    }
}
