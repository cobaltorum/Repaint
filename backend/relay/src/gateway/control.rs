//! Requests for a shard, which arrive on a Redis channel: commands to send to Discord, and
//! asking for a new session when the stream no longer reaches back to where this one started.

use std::{convert::Infallible, time::Duration};

use futures_util::StreamExt;
use redis::Client;
use repaint_service::{
    info,
    log::{self, Outage},
    warning,
};
use serde::Deserialize;
use serde_json::value::RawValue;
use tokio::{sync::mpsc, time};
use uuid::Uuid;

use crate::gateway::owned::Owned;

/// The gateway commands that may be sent: presence, voice state, members and soundboard sounds.
const SENDABLE: [u8; 4] = [3, 4, 8, 31];

const RETRY_DELAY: Duration = Duration::from_secs(1);

/// The largest request that's read.
const MAX_BYTES: usize = 8 * 1024 * 1024;

/// What's asked of a shard.
#[derive(Debug, PartialEq, Eq)]
pub enum Action {
    /// Send Discord this command.
    Send(String),
    /// Start a new session, unless this one is already gone.
    Reconnect { epoch: String },
    /// Something only relays that remember servers can do.
    Unsupported,
}

/// A request, and where its answer goes.
#[derive(Debug, PartialEq, Eq)]
pub struct Request {
    pub id: String,
    pub reply: String,
    pub action: Action,
}

/// Passes on requests for a shard for as long as it runs.
pub async fn listen(
    client: &Client,
    owned: &Owned,
    namespace: &str,
    requests: mpsc::Sender<Request>,
) -> Infallible {
    let mut outage = Outage::new("trying again every second");

    loop {
        let problem = match client.get_async_pubsub().await {
            Ok(mut subscription) => match subscription.subscribe(&owned.keys.control).await {
                Ok(()) => {
                    if let Some(lasted) = outage.recover() {
                        info!(
                            "Requests for shards arrive again after {}.",
                            log::duration(lasted)
                        );
                    }
                    let mut messages = subscription.on_message();

                    while let Some(message) = messages.next().await {
                        let request = parse(message.get_payload_bytes(), namespace);
                        // A shard with this many waiting isn't going to get to it in time.
                        if let Some(request) = request {
                            let _ = requests.try_send(request);
                        }
                    }
                    "the connection closed".to_owned()
                }
                Err(error) => error.to_string(),
            },
            Err(error) => error.to_string(),
        };

        if let Some(progress) = outage.fail() {
            warning!("Requests for shards can't be read from Redis ({problem}); {progress}.");
        }
        time::sleep(RETRY_DELAY).await;
    }
}

/// Reads a request, or none when it isn't one.
fn parse(raw: &[u8], namespace: &str) -> Option<Request> {
    #[derive(Deserialize)]
    struct Wire<'raw> {
        id: String,
        reply: String,
        op: String,
        epoch: Option<String>,
        #[serde(borrow)]
        payload: Option<&'raw RawValue>,
    }

    #[derive(Deserialize)]
    struct Command<'raw> {
        op: u8,
        #[serde(borrow)]
        d: &'raw RawValue,
    }

    if raw.len() > MAX_BYTES {
        return None;
    }

    let wire: Wire = serde_json::from_slice(raw).ok()?;
    let reply_id = wire
        .reply
        .strip_prefix(namespace)?
        .strip_prefix(":reply:")?;
    Uuid::try_parse(reply_id).ok()?;
    Uuid::try_parse(&wire.id).ok()?;

    let action = match wire.op.as_str() {
        "send" => {
            let payload = wire.payload?.get();
            let command: Command = serde_json::from_str(payload).ok()?;

            if !SENDABLE.contains(&command.op) || !command.d.get().starts_with('{') {
                return None;
            }
            Action::Send(payload.to_owned())
        }
        "reconnect" => Action::Reconnect { epoch: wire.epoch? },
        "checkpoint" => Action::Unsupported,
        _ => return None,
    };

    Some(Request {
        id: wire.id,
        reply: wire.reply,
        action,
    })
}

#[cfg(test)]
mod request_tests {
    use super::*;

    const ID: &str = "0b0e2c50-9d3c-4c55-8a5e-0f5a3a1f0c11";

    fn read(op: &str, more: &str) -> Option<Action> {
        let raw = format!(
            r#"{{"op":"{op}","shardId":0,"id":"{ID}","reply":"repaint:reply:{ID}"{more}}}"#
        );
        parse(raw.as_bytes(), "repaint").map(|request| request.action)
    }

    #[test]
    fn reads_only_known_requests() {
        let members = r#"{"op":8,"d":{"guild_id":"1"}}"#;

        assert_eq!(
            read("send", &format!(r#","payload":{members}"#)),
            Some(Action::Send(members.to_owned()))
        );
        assert_eq!(read("send", r#","payload":{"op":2,"d":{}}"#), None);
        assert_eq!(read("send", r#","payload":{"op":8,"d":1}"#), None);
        assert_eq!(read("reconnect", ""), None);
        assert_eq!(read("checkpoint", ""), Some(Action::Unsupported));
        assert_eq!(read("other", ""), None);
        assert_eq!(parse(b"{}", "repaint"), None);

        // Answers only go to this namespace's reply channels.
        let raw = format!(r#"{{"op":"checkpoint","id":"{ID}","reply":"other:reply:{ID}"}}"#);
        assert_eq!(parse(raw.as_bytes(), "repaint"), None);
    }
}
