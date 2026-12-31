//! Answers of more than one message.

use std::sync::{
    Arc,
    atomic::{AtomicBool, Ordering},
};

use repaint_responses::{Kind, Object, Rendered};
use serde_json::json;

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
    command: &'static str,
    place: Place,
}

enum Place {
    Interaction {
        interaction: Arc<Interaction>,
        /// Whether the deferred reply was filled in.
        is_answered: AtomicBool,
    },
    Message {
        channel_id: ChannelId,
        id: MessageId,
    },
}

impl Replier {
    /// Answers a command that was deferred.
    pub fn to_interaction(
        app: &Arc<App>,
        settings: &Arc<GuildSettings>,
        command: &'static str,
        interaction: &Arc<Interaction>,
    ) -> Self {
        let place = Place::Interaction {
            interaction: Arc::clone(interaction),
            is_answered: AtomicBool::new(false),
        };
        Self::new(app, settings, command, place)
    }

    pub fn to_message(
        app: &Arc<App>,
        settings: &Arc<GuildSettings>,
        command: &'static str,
        message: &IncomingMessage,
    ) -> Self {
        let place = Place::Message {
            channel_id: message.channel_id,
            id: message.id,
        };
        Self::new(app, settings, command, place)
    }

    fn new(
        app: &Arc<App>,
        settings: &Arc<GuildSettings>,
        command: &'static str,
        place: Place,
    ) -> Self {
        Self {
            app: Arc::clone(app),
            settings: Arc::clone(settings),
            command,
            place,
        }
    }

    /// Sends a message, unless the server turned it off.
    pub async fn send(&self, message: Rendered) -> Result<(), Failure> {
        let Rendered::Ready { body, .. } = message else {
            return Ok(());
        };
        let (app, settings) = (&self.app, &self.settings);
        let delete_after = settings.delete_reply_after(self.command, Kind::Normal);
        match &self.place {
            Place::Interaction {
                interaction,
                is_answered,
            } => {
                let discord = &app.discord;
                if !is_answered.swap(true, Ordering::Relaxed) {
                    discord.edit_reply(interaction, &body, &[]).await?;
                    if let Some(after) = delete_after {
                        delete_reply_later(app, interaction, None, after);
                    }
                    return Ok(());
                }
                let mut body = body;
                if settings.is_private(self.command) {
                    hide(&mut body);
                }
                let sent = discord.follow_up(interaction, &body, &[]).await?;
                if let Some(after) = delete_after {
                    delete_reply_later(app, interaction, Some(sent.id), after);
                }
            }
            Place::Message { channel_id, id } => {
                let body = self.refer(body, *id);
                let sent = app.discord.create_message(*channel_id, &body, &[]);
                let sent = sent.await?;
                if let Some(after) = delete_after {
                    delete_later(app, sent.channel_id, sent.id, after);
                }
            }
        }
        Ok(())
    }

    /// Makes a message a reply, unless what it replies to is about to be deleted.
    fn refer(&self, mut body: Object, id: MessageId) -> Object {
        if self.settings.delete_input_after(self.command).is_none() {
            let reference = json!({ "message_id": id, "fail_if_not_exists": false });
            body.insert("message_reference".to_owned(), reference);
        }
        body
    }

    /// Takes away the deferred reply if nothing was sent. Discord would say that Repaint is
    /// thinking forever.
    pub async fn finish(&self) {
        if let Place::Interaction {
            interaction,
            is_answered,
        } = &self.place
            && !is_answered.load(Ordering::Relaxed)
        {
            let _ = self.app.discord.delete_reply(interaction).await;
        }
    }
}
