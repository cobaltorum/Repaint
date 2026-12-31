//! What a member set for themselves, in every server.

use std::sync::Arc;

use repaint_config::user::User;
use repaint_responses::{Compiled, Object, Rendered, TemplateError, compile, definition};

use super::{
    common,
    guild::{RenderError, default_response},
};
use crate::{cache::Cache, ids::GuildId};

/// The one message members can change.
const NOTIFICATION: &str = "highlights.notification";

/// A user's settings.
pub struct UserSettings {
    pub data: User,
    notification: Option<Compiled>,
    cache: Arc<Cache>,
}

impl UserSettings {
    pub fn new(data: User, cache: Arc<Cache>) -> Result<Self, TemplateError> {
        let own = data.highlights.notification.as_ref();
        let notification = own
            .zip(definition(NOTIFICATION))
            .map(|(own, definition)| {
                compile(
                    own.template.as_ref().unwrap_or(&definition.template),
                    &definition.variables,
                    definition.kind,
                    definition.format,
                    own.enabled,
                )
            })
            .transpose()?;

        Ok(Self {
            data,
            notification,
            cache,
        })
    }

    /// Fills in the message that tells the user about a highlight in a server.
    pub fn render_notification(
        &self,
        guild_id: GuildId,
        mut variables: Object,
    ) -> Result<Rendered, RenderError> {
        let message = match &self.notification {
            Some(own) => own,
            None => default_response(NOTIFICATION)?,
        };
        let used = message.variables().keys();
        common::add(&mut variables, used, &self.cache, guild_id, NOTIFICATION);
        message
            .render(&variables)
            .map_err(|error| RenderError::Variable(NOTIFICATION.to_owned(), error))
    }
}
