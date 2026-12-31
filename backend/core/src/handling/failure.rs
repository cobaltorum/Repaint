use std::fmt;

use repaint_responses::Object;
use repaint_service::error;
use serde_json::json;
use twilight_model::id::{Id, marker::GenericMarker};
use uuid::Uuid;

use super::Reply;
use crate::{
    app::App,
    discord::DiscordError,
    error_log::{Problem, Report},
    ids::{ChannelId, GuildId, UserId},
    settings::{LoadError, RenderError},
    socket::RequestError,
};

/// Why something couldn't be done. Never says what a message holds.
#[derive(Debug, thiserror::Error)]
pub enum Failure {
    #[error(transparent)]
    Database(#[from] repaint_database::Error),
    #[error(transparent)]
    Discord(#[from] DiscordError),
    #[error(transparent)]
    Render(#[from] RenderError),
    #[error("{0}")]
    Service(#[from] RequestError),
    #[error(transparent)]
    Settings(#[from] LoadError),
    /// A setting that can't work, which the server's staff can change.
    #[error("{}", .0.title())]
    Setting(Problem),
    #[error("{0}")]
    Other(String),
}

impl From<diesel::result::Error> for Failure {
    fn from(error: diesel::result::Error) -> Self {
        Self::Database(error.into())
    }
}

/// Where something failed.
#[derive(Clone, Copy, Debug, Default)]
pub struct Place<'a> {
    pub guild_id: Option<GuildId>,
    pub channel_id: Option<ChannelId>,
    /// The user, message or role it was about.
    pub target_id: Option<Id<GenericMarker>>,
    pub command: Option<&'a str>,
    pub response_key: Option<&'a str>,
    pub rule_id: Option<&'a str>,
}

impl Place<'_> {
    pub fn server(guild_id: GuildId) -> Self {
        Self {
            guild_id: Some(guild_id),
            ..Self::default()
        }
    }

    /// Something about a member or user of a server.
    pub fn member(guild_id: GuildId, id: UserId) -> Self {
        Self {
            guild_id: Some(guild_id),
            target_id: Some(id.cast()),
            ..Self::default()
        }
    }
}

/// Where to read more about a failure.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Reference {
    /// The entry in the server's error log, which its staff can read.
    ErrorLog(String),
    /// The line in Repaint's own log.
    Own(String),
}

impl fmt::Display for Reference {
    fn fmt(&self, output: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::ErrorLog(id) | Self::Own(id) => output.write_str(id),
        }
    }
}

impl Reference {
    /// Tells whoever used a command or component that it failed.
    pub(super) fn reply(&self, what: &str) -> Reply {
        let content = match self {
            Self::ErrorLog(id) => format!(
                "Discord could not complete this action. Server staff can check Error Log in the \
                 dashboard for the cause and suggested fix. Reference: `{id}`."
            ),
            Self::Own(id) => format!(
                "An error occurred while executing this {what}. Please include this ID when \
                 reporting the bug: `{id}`."
            ),
        };
        let mut body = Object::new();
        body.insert("content".to_owned(), content.into());
        body.insert("allowed_mentions".to_owned(), json!({ "parse": [] }));
        Reply::error(body)
    }
}

impl App {
    /// Writes down a failure: in the server's error log when its staff can fix it, and in
    /// Repaint's own otherwise.
    ///
    /// # Arguments
    ///
    /// * `operation` - What Repaint was doing, as a sentence.
    pub fn report(&self, failure: &Failure, operation: &str, place: Place<'_>) -> Reference {
        let problem = match failure {
            Failure::Discord(error) => error.problem(),
            Failure::Setting(problem) => Some(*problem),
            _ => None,
        };

        if let (Some(problem), Some(guild_id)) = (problem, place.guild_id) {
            let command: String = place
                .command
                .unwrap_or_default()
                .chars()
                .filter(|character| character.is_ascii_alphanumeric() || "_-".contains(*character))
                .take(64)
                .collect();
            let operation = match command.as_str() {
                "" => operation.to_owned(),
                command => format!("{operation} ({command})"),
            };
            return Reference::ErrorLog(self.errors.record(Report {
                channel_id: place.channel_id,
                target_id: place.target_id,
                response_key: place.response_key,
                rule_id: place.rule_id,
                ..Report::new(guild_id, problem, &operation)
            }));
        }

        let id = Uuid::new_v4().simple().to_string();
        let guild = place.guild_id.map(|id| format!(" in server {id}"));
        let command = place.command.map(|name| format!(" ({name})"));
        error!(
            "{}{}{}: {failure} (ID {id})",
            operation.trim_end_matches('.'),
            guild.unwrap_or_default(),
            command.unwrap_or_default()
        );
        Reference::Own(id)
    }
}
