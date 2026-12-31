//! What the relay publishes. Dispatches go to the shard's stream; heartbeats and lifecycle frames
//! only reach whoever is listening right then. The TypeScript version reads the same frames.

use serde::Serialize;

/// Wraps a packet from Discord, exactly as it was sent, with its place in the session.
///
/// # Arguments
///
/// * `previous` - The sequence published before this one. It's only named when some in between
///   were left out.
pub fn dispatch(shard_id: u32, epoch: &str, sequence: u64, previous: u64, packet: &str) -> String {
    let left_out = if previous + 1 == sequence {
        String::new()
    } else {
        format!(r#""previous":{previous},"#)
    };

    format!(
        r#"{{"version":1,"kind":"dispatch","shardId":{shard_id},"epoch":"{epoch}","sequence":{sequence},{left_out}"packet":{packet}}}"#
    )
}

/// Says the shard is alive, and how far its stream goes.
pub fn heartbeat(shard_id: u32, epoch: &str, sequence: u64, latency_ms: f64) -> String {
    serde_json::json!({
        "version": 1,
        "kind": "heartbeat",
        "shardId": shard_id,
        "epoch": epoch,
        "sequence": sequence,
        "latency": latency_ms
    })
    .to_string()
}

/// Something that happened to a shard's connection.
#[derive(Clone, Copy, Debug, Serialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum EventKind {
    GatewayConnect,
    GatewayDisconnect,
    GatewaySyncStart,
    GatewaySyncComplete,
    ShardReady,
    ShardResume,
}

/// How a shard gets its connection back.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Recovery {
    Resume,
    Identify,
    None,
}

/// Why a shard's connection ended.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Disconnect {
    pub close_code: u16,
    pub cause: &'static str,
    pub recovery: Recovery,
    pub reason: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_heartbeat_ack_ago_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_dispatch_ago_ms: Option<u64>,
}

/// Announces what happened to a shard's connection.
pub fn lifecycle(shard_id: u32, kind: EventKind, disconnect: Option<&Disconnect>) -> String {
    #[derive(Serialize)]
    struct Frame<'event> {
        version: u8,
        kind: &'static str,
        event: Event<'event>,
    }

    #[derive(Serialize)]
    struct Event<'event> {
        #[serde(rename = "type")]
        kind: EventKind,
        #[serde(rename = "shardId")]
        shard_id: u32,
        #[serde(flatten)]
        disconnect: Option<&'event Disconnect>,
    }

    serde_json::to_string(&Frame {
        version: 1,
        kind: "lifecycle",
        event: Event {
            kind,
            shard_id,
            disconnect,
        },
    })
    .unwrap_or_default()
}
