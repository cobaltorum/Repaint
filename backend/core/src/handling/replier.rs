//! Answers of more than one message.

use std::sync::{
    Arc,
    atomic::{AtomicBool, Ordering},
};

use repaint_responses::{Kind, Object, Rendered};
use serde_json::json;
use twilight_model::id::{Id, marker::ApplicationMarker};

use super::{
    Failure, IncomingMessage, Interaction,
    run_interaction::{delete_reply_later, hide},
    run_message::delete_later,
};
use crate::{
    app::App,
    ids::{ChannelId, MessageId},
    settings::GuildSettings,
};

/// Sends a command's messages, each the way its only answer would be sent.
pub struct Replier {
    app: Arc<App>,
    settings: Arc<GuildSettings>,
    command: String,
    place: Place,
}

enum Place {
    Interaction {
        interaction: Arc<Interaction>,
        /// Whether the deferred reply was used.
        is_answered: AtomicBool,
    },
    /// Under the message with a button, menu or form.
    Component(Arc<Interaction>),
    Message {
        channel_id: ChannelId,
        id: MessageId,
    },
    /// Where a command was used a while ago.
    Channel(ChannelId),
}

impl Replier {
    /// Answers a command that was deferred.
    pub fn to_interaction(
        app: &Arc<App>,
        settings: &Arc<GuildSettings>,
        command: &str,
        interaction: &Arc<Interaction>,
    ) -> Self {
        let place = Place::Interaction {
            interaction: Arc::clone(interaction),
            is_answered: AtomicBool::new(false),
        };
        Self::new(app, settings, command, place)
    }

    /// Answers a button, menu or form, whose message was updated or left as it is.
    pub fn to_component(
        app: &Arc<App>,
        settings: &Arc<GuildSettings>,
        command: &str,
        interaction: &Arc<Interaction>,
    ) -> Self {
        let place = Place::Component(Arc::clone(interaction));
        Self::new(app, settings, command, place)
    }

    pub fn to_message(
        app: &Arc<App>,
        settings: &Arc<GuildSettings>,
        command: &str,
        message: &IncomingMessage,
    ) -> Self {
        let place = Place::Message {
            channel_id: message.channel_id,
            id: message.id,
        };
        Self::new(app, settings, command, place)
    }

    /// Says something in a channel, once nobody waits for an answer anymore.
    pub fn to_channel(
        app: &Arc<App>,
        settings: &Arc<GuildSettings>,
        command: &str,
        channel_id: ChannelId,
    ) -> Self {
        Self::new(app, settings, command, Place::Channel(channel_id))
    }

    fn new(app: &Arc<App>, settings: &Arc<GuildSettings>, command: &str, place: Place) -> Self {
        Self {
            app: Arc::clone(app),
            settings: Arc::clone(settings),
            command: command.to_owned(),
            place,
        }
    }

    /// Sends a message, unless the server turned it off.
    pub async fn send(&self, message: Rendered) -> Result<(), Failure> {
        self.answer(message, None, Kind::Normal).await
    }

    /// Sends a message, unless the server turned it off.
    ///
    /// # Arguments
    ///
    /// * `is_private` - Whether only whoever used the command sees it. None follows the settings.
    pub async fn answer(
        &self,
        message: Rendered,
        is_private: Option<bool>,
        kind: Kind,
    ) -> Result<(), Failure> {
        if let Rendered::Ready { body, .. } = message {
            self.answer_with(body, is_private, kind).await?;
        }
        Ok(())
    }

    /// Sends a message, and gets its ID.
    pub async fn answer_with(
        &self,
        mut body: Object,
        is_private: Option<bool>,
        kind: Kind,
    ) -> Result<MessageId, Failure> {
        let (app, settings) = (&self.app, &self.settings);
        let discord = &app.discord;
        let is_usually_private = settings.is_private(&self.command);
        let is_private = is_private.unwrap_or(is_usually_private);
        let delete_after = settings.delete_reply_after(&self.command, kind);

        let interaction = match &self.place {
            Place::Interaction {
                interaction,
                is_answered,
            } => {
                if !is_answered.swap(true, Ordering::Relaxed) {
                    if is_private == is_usually_private {
                        let sent = discord.edit_reply(interaction, &body, &[]).await?;
                        if let Some(after) = delete_after {
                            delete_reply_later(app, interaction, None, after);
                        }
                        return Ok(sent.id);
                    }
                    // Who sees the deferred reply can't change, so it makes way for another.
                    let _ = discord.delete_reply(interaction).await;
                }
                interaction
            }
            Place::Component(interaction) => interaction,
            Place::Message { channel_id, .. } | Place::Channel(channel_id) => {
                if let Place::Message { id, .. } = &self.place {
                    self.refer(&mut body, *id);
                }
                let sent = discord.create_message(*channel_id, &body, &[]).await?;
                if let Some(after) = delete_after {
                    delete_later(app, sent.channel_id, sent.id, after);
                }
                return Ok(sent.id);
            }
        };
        if is_private {
            hide(&mut body);
        }
        let sent = discord.follow_up(interaction, &body, &[]).await?;
        if let Some(after) = delete_after {
            delete_reply_later(app, interaction, Some(sent.id), after);
        }
        Ok(sent.id)
    }

    /// Makes a message a reply, unless what it replies to is about to be deleted.
    fn refer(&self, body: &mut Object, id: MessageId) {
        if self.settings.delete_input_after(&self.command).is_none() {
            let reference = json!({ "message_id": id, "fail_if_not_exists": false });
            body.insert("message_reference".to_owned(), reference);
        }
    }

    /// Whether it answers a button, menu or form, whose own message it can change.
    pub fn can_edit_source(&self) -> bool {
        matches!(self.place, Place::Component(_))
    }

    /// Changes the message with the button, menu or form.
    pub async fn edit_source(&self, body: &Object) -> Result<MessageId, Failure> {
        let Place::Component(interaction) = &self.place else {
            return Err(Failure::Other("there's no message to change".to_owned()));
        };
        let edited = self.app.discord.edit_reply(interaction, body, &[]);
        Ok(edited.await?.id)
    }

    /// Gets what the messages can still be changed with later, where Discord gave something.
    pub fn token(&self) -> Option<(Id<ApplicationMarker>, &str)> {
        match &self.place {
            Place::Interaction { interaction, .. } | Place::Component(interaction) => {
                Some((interaction.application_id, interaction.token()))
            }
            Place::Message { .. } | Place::Channel(_) => None,
        }
    }

    /// Fills in the deferred reply if nothing was sent, or takes it away without a message.
    /// Discord would say that Repaint is thinking forever.
    pub async fn finish(&self, done: impl FnOnce() -> Option<Rendered>) {
        let Place::Interaction {
            interaction,
            is_answered,
        } = &self.place
        else {
            return;
        };
        if is_answered.swap(true, Ordering::Relaxed) {
            return;
        }
        let discord = &self.app.discord;
        let _ = match done() {
            Some(Rendered::Ready { body, .. }) => {
                discord.edit_reply(interaction, &body, &[]).await.map(drop)
            }
            _ => discord.delete_reply(interaction).await,
        };
    }
}
