//! One server's settings, and the messages it gets.

use std::sync::Arc;

use repaint_config::{Guild, tiers::Limit};
use repaint_responses::{
    Compiled, Kind, Object, Rendered, RenderedText, TemplateError, VariableError, definition,
};

use super::{common, messages::Messages};
use crate::{
    automod::ServerRules,
    cache::Cache,
    custom_commands::CustomCommand,
    error_log::{ErrorLog, Problem, Report},
    handling::{Failure, Reply, running_usage},
    ids::GuildId,
    plans::Plan,
};

/// Repaint's own mistake in sending a message.
#[derive(Debug, PartialEq, Eq, thiserror::Error)]
pub enum RenderError {
    #[error("there's no message \"{0}\"")]
    Unknown(String),
    #[error("the message \"{0}\" {1}")]
    Variable(String, VariableError),
}

/// A server's settings. They don't change; a server that saves gets new ones.
pub struct GuildSettings {
    pub id: GuildId,
    pub data: Guild,
    pub plan: Plan,
    /// Whether these are the defaults, since what the server saved can't be used.
    pub is_broken: bool,
    /// Its automod rules and blocked names, ready to be used.
    pub automod: ServerRules,
    /// The commands it built, as far as they're on and its plan reaches.
    pub custom: Vec<Arc<CustomCommand>>,
    messages: Messages,
    cache: Arc<Cache>,
    errors: Arc<ErrorLog>,
}

impl GuildSettings {
    pub fn new(
        id: GuildId,
        data: Guild,
        plan: Plan,
        cache: Arc<Cache>,
        errors: Arc<ErrorLog>,
    ) -> Result<Self, TemplateError> {
        let custom = CustomCommand::all(&data, plan.limits.get(Limit::CustomCommands));
        Ok(Self {
            id,
            custom,
            messages: Messages::compile(&data, &plan.limits)?,
            data,
            plan,
            is_broken: false,
            automod: ServerRules::default(),
            cache,
            errors,
        })
    }

    pub fn limit(&self, limit: Limit) -> i64 {
        self.plan.limits.get(limit)
    }

    /// Holds a setting to what the server's plan allows.
    pub fn clamp(&self, limit: Limit, value: i64) -> i64 {
        value.min(self.limit(limit))
    }

    /// Fills in one of Repaint's messages, in the server's version if it has one.
    pub fn render(&self, key: &str, variables: Object) -> Result<Rendered, RenderError> {
        self.fill(self.response(key)?, key, variables)
    }

    /// Fills in one of Repaint's messages as the answer to a command or button.
    pub fn reply(&self, key: &str, variables: Object) -> Result<Reply, Failure> {
        let kind = definition(key).map_or(Kind::Normal, |definition| definition.kind);
        Ok(Reply::new(self.render(key, variables)?, kind))
    }

    /// Fills in one of Repaint's messages as it is without the server's changes.
    pub fn render_default(&self, key: &str, variables: Object) -> Result<Rendered, RenderError> {
        self.fill(default_response(key)?, key, variables)
    }

    /// Fills in the text of a file.
    pub fn render_text(&self, key: &str, variables: Object) -> Result<RenderedText, RenderError> {
        self.fill_text(self.response(key)?, key, variables)
    }

    /// Fills in the text of a file as it is without the server's changes.
    pub fn render_text_default(
        &self,
        key: &str,
        variables: Object,
    ) -> Result<RenderedText, RenderError> {
        self.fill_text(default_response(key)?, key, variables)
    }

    /// Fills in a message that an automod rule sends, unless the server deleted it or its plan
    /// doesn't reach that far.
    pub fn render_automod(
        &self,
        id: &str,
        variables: Object,
    ) -> Result<Option<Rendered>, RenderError> {
        let message = self.messages.automod.get(id);
        message
            .map(|message| self.fill(message, &format!("automod.{id}"), variables))
            .transpose()
    }

    /// Fills in a message of one of the server's own commands.
    pub fn render_custom(
        &self,
        message: &Compiled,
        key: &str,
        variables: Object,
    ) -> Result<Rendered, RenderError> {
        self.fill(message, key, variables)
    }

    /// Fills in a message sent after a punishment.
    ///
    /// # Arguments
    ///
    /// * `place` - Where it is in the settings: `Warn:0`, or `threshold:<ID>:0`.
    pub fn render_infraction(
        &self,
        place: &str,
        variables: Object,
    ) -> Result<Option<Rendered>, RenderError> {
        let message = self.messages.infractions.get(place);
        message
            .map(|message| self.fill(message, &format!("infractions.actions.{place}"), variables))
            .transpose()
    }

    /// Whether a message comes with one of its files, which servers can take out.
    pub fn has_attachment(&self, key: &str, attachment: &str) -> bool {
        let overrides = &self.data.responses.overrides;
        let response = overrides.iter().find(|response| response.key == key);
        let removed = response.and_then(|response| response.removed_attachments.as_ref());
        !removed.is_some_and(|removed| removed.iter().any(|name| name == attachment))
    }

    fn response(&self, key: &str) -> Result<&Compiled, RenderError> {
        match self.messages.overrides.get(key) {
            Some(own) => Ok(own),
            None => default_response(key),
        }
    }

    /// Fills in a message. One that had to be cut still sends, and the server's error log says
    /// which needs a length.
    fn fill(
        &self,
        message: &Compiled,
        key: &str,
        mut variables: Object,
    ) -> Result<Rendered, RenderError> {
        self.add_common(message, key, &mut variables);
        let rendered = message
            .render(&variables)
            .map_err(|error| RenderError::Variable(key.to_owned(), error))?;

        if let Rendered::Ready {
            shortened: true, ..
        } = rendered
        {
            self.errors.record(Report {
                response_key: Some(key),
                ..Report::new(
                    self.id,
                    Problem::ResponseShortened,
                    "Send a response that was too long for Discord.",
                )
            });
        }
        Ok(rendered)
    }

    fn fill_text(
        &self,
        message: &Compiled,
        key: &str,
        mut variables: Object,
    ) -> Result<RenderedText, RenderError> {
        self.add_common(message, key, &mut variables);
        message
            .render_text(&variables)
            .map_err(|error| RenderError::Variable(key.to_owned(), error))
    }

    fn add_common(&self, message: &Compiled, key: &str, variables: &mut Object) {
        let used = message.variables().keys();
        common::add(variables, used, &self.cache, self.id, key);

        let is_explained = ["command_usage", "command_help"]
            .iter()
            .any(|name| message.variables().contains_key(*name));
        if let Some(me) = self.cache.me().filter(|_| is_explained) {
            running_usage(variables, &self.data, me.user.id);
        }
    }
}

/// Gets one of Repaint's messages without a server's changes.
pub fn default_response(key: &str) -> Result<&'static Compiled, RenderError> {
    definition(key)
        .map(|definition| definition.compiled())
        .ok_or_else(|| RenderError::Unknown(key.to_owned()))
}
