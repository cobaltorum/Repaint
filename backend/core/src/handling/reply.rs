use futures_util::future::BoxFuture;
use repaint_responses::{Kind, Object, Rendered, with_control_rows};
use serde_json::Value;

use super::Failure;
use crate::discord::File;

/// What a command or button answers.
pub struct Reply {
    /// None when it sent its answer itself.
    pub message: Option<Rendered>,
    pub kind: Kind,
    pub files: Vec<File>,
    /// A second message, for what takes longer. It's sent once it's there.
    pub follow_up: Option<BoxFuture<'static, Result<Option<Rendered>, Failure>>>,
}

impl Reply {
    pub fn new(message: Rendered, kind: Kind) -> Self {
        Self {
            message: Some(message),
            kind,
            files: Vec::new(),
            follow_up: None,
        }
    }

    /// Nothing more to say.
    pub fn none() -> Self {
        Self {
            message: None,
            kind: Kind::Normal,
            files: Vec::new(),
            follow_up: None,
        }
    }

    pub fn error(body: Object) -> Self {
        let message = Rendered::Ready {
            body,
            shortened: false,
        };
        Self::new(message, Kind::Error)
    }

    /// Puts Repaint's own buttons and menus below the message, in place of any it had.
    pub fn with_rows(mut self, rows: Vec<Value>) -> Self {
        if let Some(Rendered::Ready { body, .. }) = &mut self.message {
            *body = with_control_rows(std::mem::take(body), rows);
        }
        self
    }
}
