//! Keeps how commands went, and how long they have to wait.

use std::time::Duration;

use jiff::Timestamp;
use repaint_text::parse_duration;

use super::queries;
use crate::{app::App, handling::Failure, ids::GuildId};

/// How long runs are kept.
const KEPT: Duration = Duration::from_secs(14 * 24 * 60 * 60);

pub async fn delete_old_runs(app: &App) -> Result<(), Failure> {
    let mut connection = app.database.get().await?;
    Ok(queries::delete_runs(&mut connection, Timestamp::now() - KEPT).await?)
}

/// Starts a cooldown.
///
/// # Returns
///
/// When the one that's still running ends, in milliseconds since 1970.
pub async fn claim_cooldown(
    app: &App,
    guild_id: GuildId,
    command: &str,
    subject: &str,
    duration: &str,
) -> Result<Option<i64>, Failure> {
    let Some(duration) = parse_duration(duration) else {
        return Ok(None);
    };
    let failed = |error: redis::RedisError| Failure::Other(format!("Redis failed: {error}"));
    // The TypeScript version uses the same key, so cooldowns outlast changing between them.
    let key = format!("repaint:custom-command-cooldown:{guild_id}:{command}:{subject}");
    let mut redis = app.redis.clone();
    let claimed: Option<String> = redis::cmd("SET")
        .arg(&key)
        .arg("1")
        .arg("PX")
        .arg(duration as i64)
        .arg("NX")
        .query_async(&mut redis)
        .await
        .map_err(failed)?;
    if claimed.is_some() {
        return Ok(None);
    }
    let left: i64 = redis::cmd("PTTL")
        .arg(&key)
        .query_async(&mut redis)
        .await
        .map_err(failed)?;
    Ok(Some(Timestamp::now().as_millisecond() + left.max(0)))
}
