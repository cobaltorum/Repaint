use std::time::Duration;

use reqwest::{Response, StatusCode};
use serde::Deserialize;

use crate::error_log::Problem;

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
        }

        let status = response.status();
        let body = response.bytes().await.unwrap_or_default();
        let mut body: Body = serde_json::from_slice(&body).unwrap_or_default();
        if body.message.is_empty() {
            body.message = status.canonical_reason().unwrap_or("no reason").to_owned();
        }

        Self::Refused {
            request,
            status: status.as_u16(),
            code: body.code,
            message: body.message,
        }
    }

    /// Whether Discord says that what was asked for doesn't exist.
    pub fn is_not_found(&self) -> bool {
        self.status() == Some(StatusCode::NOT_FOUND.as_u16())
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
