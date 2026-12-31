//! Tells the log about lost connections: when one is lost, when it takes long to come back, and
//! when it's back.

use std::time::Duration;

use repaint_service::{error, info, log, warning};
use tokio::time::Instant;

use crate::gateway::frames::{Disconnect, Recovery};

/// How long a shard may be gone before that's worth a warning.
const PATIENCE: Duration = Duration::from_secs(10);

/// Lost connections within this time count as recent.
const RECENT: Duration = Duration::from_secs(5 * 60);

/// A shard's lost connection, and the ones shortly before it.
pub struct Recoveries {
    shard_id: u32,
    lost: Option<Lost>,
    recent: Vec<Instant>,
}

struct Lost {
    since: Instant,
    was_warned: bool,
}

impl Recoveries {
    pub fn new(shard_id: u32) -> Self {
        Self {
            shard_id,
            lost: None,
            recent: Vec::new(),
        }
    }

    pub fn disconnected(&mut self, event: &Disconnect) {
        let now = Instant::now();
        self.recent
            .retain(|time| now.duration_since(*time) < RECENT);
        self.recent.push(now);
        self.lost.get_or_insert(Lost {
            since: now,
            was_warned: false,
        });

        let what_next = match event.recovery {
            Recovery::Resume => " Continuing the session on a new connection.",
            Recovery::Identify => " Starting a new session.",
            Recovery::None => "",
        };
        let line = format!(
            "Shard {} lost its connection to Discord (code {}). {}{what_next}",
            self.shard_id, event.close_code, event.reason
        );

        if event.recovery == Recovery::None {
            error!("{line}");
        } else if self.recent.len() >= 3 {
            warning!("{line} That's {} times in five minutes.", self.recent.len());
        } else if matches!(
            event.cause,
            "discord_reconnect" | "resume_requested" | "normal_close"
        ) {
            info!("{line}");
        } else {
            warning!("{line}");
        }
    }

    /// Notes that connecting didn't work. It goes on trying, so only the first time is logged.
    pub fn connecting_failed(&mut self, problem: &str) {
        if self.lost.is_none() {
            warning!(
                "Shard {} can't connect to Discord ({problem}). Trying until it can.",
                self.shard_id
            );
            self.lost = Some(Lost {
                since: Instant::now(),
                was_warned: false,
            });
        }
    }

    /// Warns once when the shard has been gone for long.
    pub fn check(&mut self) {
        if let Some(lost) = &mut self.lost
            && !lost.was_warned
            && lost.since.elapsed() >= PATIENCE
        {
            lost.was_warned = true;
            warning!(
                "Shard {} has been without a connection to Discord for {}. Still trying.",
                self.shard_id,
                log::duration(lost.since.elapsed())
            );
        }
    }

    pub fn connected(&mut self, is_resumed: bool) {
        let after = self
            .lost
            .take()
            .map(|lost| format!(" after {}", log::duration(lost.since.elapsed())));

        match (is_resumed, after) {
            (true, after) => info!(
                "Shard {} continued its session{}. Discord sent everything it missed.",
                self.shard_id,
                after.unwrap_or_default()
            ),
            (false, Some(after)) => warning!(
                "Shard {} is connected again{after}, with a new session. Discord doesn't send what happened in between.",
                self.shard_id
            ),
            (false, None) => info!("Shard {} connected with a new session.", self.shard_id),
        }
    }
}
