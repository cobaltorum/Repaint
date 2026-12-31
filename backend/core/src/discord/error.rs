use std::time::Duration;

use reqwest::{Response, StatusCode};
use serde::Deserialize;
use serde_json::Value;

use crate::error_log::Problem;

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
    pub(super) async fn read(response: Response, request: String) -> Self {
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
