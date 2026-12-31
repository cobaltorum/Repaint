//! What the relay asks Discord before it connects.

use std::time::Duration;

use repaint_service::warning;
use serde::{Deserialize, de::DeserializeOwned};
use tokio::time;
use twilight_gateway::queue::InMemoryQueue;

const API: &str = "https://discord.com/api/v10";
const ATTEMPTS: u32 = 3;
const TIMEOUT: Duration = Duration::from_secs(10);

/// The application flags that allow the presence intent, for large and small bots.
const PRESENCE_FLAGS: u64 = 1 << 12 | 1 << 13;

/// Asks how many sessions may be started, and makes the queue that keeps to it.
///
/// # Errors
///
/// Returns an error when Discord refuses the token or can't be asked.
pub async fn session_queue(http: &reqwest::Client, token: &str) -> Result<InMemoryQueue, String> {
    #[derive(Deserialize)]
    struct Gateway {
        session_start_limit: Limit,
    }

    #[derive(Deserialize)]
    struct Limit {
        total: u32,
        remaining: u32,
        reset_after: u64,
        max_concurrency: u16,
    }

    let limit = ask::<Gateway>(http, token, "/gateway/bot")
        .await?
        .session_start_limit;

    if limit.remaining < 10 {
        warning!(
            "Discord allows {} more new sessions in the next {}.",
            limit.remaining,
            repaint_service::log::duration(Duration::from_millis(limit.reset_after))
        );
    }

    Ok(InMemoryQueue::new(
        limit.max_concurrency.max(1),
        limit.remaining.min(limit.total),
        Duration::from_millis(limit.reset_after),
        limit.total,
    ))
}

/// Checks whether the application may ask for presences. Asking without being allowed to would
/// close every shard, so everything else runs without them instead.
pub async fn allows_presences(http: &reqwest::Client, token: &str) -> bool {
    #[derive(Deserialize)]
    struct Application {
        flags: u64,
    }

    match ask::<Application>(http, token, "/applications/@me").await {
        Ok(application) if application.flags & PRESENCE_FLAGS != 0 => true,
        Ok(_) => {
            warning!(
                "GATEWAY_STATUSES is on, but the application doesn't have the presence intent, so custom statuses aren't read. Everything else runs. Restart the relay once Discord grants the intent."
            );
            false
        }
        Err(problem) => {
            warning!(
                "GATEWAY_STATUSES is on, but the presence intent couldn't be checked, so custom statuses aren't read. Everything else runs. Restart the relay to check again. {problem}"
            );
            false
        }
    }
}

async fn ask<Answer: DeserializeOwned>(
    http: &reqwest::Client,
    token: &str,
    path: &str,
) -> Result<Answer, String> {
    let mut problem = String::new();

    for attempt in 1..=ATTEMPTS {
        let response = http
            .get(format!("{API}{path}"))
            .header("Authorization", format!("Bot {token}"))
            .timeout(TIMEOUT)
            .send()
            .await;

        problem = match response {
            Ok(response) if response.status().as_u16() == 401 => {
                return Err("Discord refused the bot's token. Check BOT_TOKEN.".to_owned());
            }
            Ok(response) if response.status().is_success() => {
                let answer = response.bytes().await.map_err(|error| error.to_string());
                match answer.map(|body| serde_json::from_slice(&body)) {
                    Ok(Ok(answer)) => return Ok(answer),
                    Ok(Err(error)) => error.to_string(),
                    Err(error) => error,
                }
            }
            Ok(response) => format!("status {}", response.status()),
            Err(error) => error.to_string(),
        };

        if attempt < ATTEMPTS {
            time::sleep(Duration::from_secs(attempt.into())).await;
        }
    }

    Err(format!("Discord couldn't be asked for {path}: {problem}."))
}
