//! Questions that wait for a button, such as whether to really delete something.

use std::{
    collections::HashMap,
    sync::{Arc, Mutex, MutexGuard, PoisonError},
    time::Duration,
};

use repaint_responses::{Object, with_control_rows};
use serde_json::{Value, json};

use super::{Failure, IncomingMessage, Interaction};
use crate::{
    app::App,
    ids::{ChannelId, MessageId},
};

/// How long a question can be answered.
const LIFETIME: Duration = Duration::from_secs(60);

/// What was asked and not answered yet, by the ID of the command that asked.
pub struct Prompts<Kind>(Mutex<HashMap<u64, Arc<Kind>>>);

impl<Kind> Default for Prompts<Kind> {
    fn default() -> Self {
        Self(Mutex::default())
    }
}

impl<Kind> Prompts<Kind> {
    pub fn get(&self, id: u64) -> Option<Arc<Kind>> {
        self.lock().get(&id).cloned()
    }

    /// Takes a question, so nobody else can answer it.
    pub fn take(&self, id: u64) -> Option<Arc<Kind>> {
        self.lock().remove(&id)
    }

    fn lock(&self) -> MutexGuard<'_, HashMap<u64, Arc<Kind>>> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

/// The command that asks something.
#[derive(Clone, Copy)]
pub enum Asker<'a> {
    Interaction(&'a Arc<Interaction>),
    Message(&'a IncomingMessage),
}

/// A message with buttons.
enum Sent {
    Reply(Arc<Interaction>),
    Message(ChannelId, MessageId),
}

impl Asker<'_> {
    pub fn id(&self) -> u64 {
        match self {
            Self::Interaction(interaction) => interaction.id.get(),
            Self::Message(message) => message.id.get(),
        }
    }

    async fn send(&self, app: &App, mut body: Object) -> Result<Sent, Failure> {
        Ok(match self {
            Self::Interaction(interaction) => {
                // The command was deferred, so this fills in its reply.
                app.discord.edit_reply(interaction, &body, &[]).await?;
                Sent::Reply(Arc::clone(interaction))
            }
            Self::Message(message) => {
                let reference = json!({ "message_id": message.id, "fail_if_not_exists": false });
                body.insert("message_reference".to_owned(), reference);
                let sent = app.discord.create_message(message.channel_id, &body, &[]);
                let sent = sent.await?;
                Sent::Message(sent.channel_id, sent.id)
            }
        })
    }
}

impl App {
    /// Asks something, and says so when nobody answers in time.
    ///
    /// # Arguments
    ///
    /// * `prompts` - Where questions of its kind are kept.
    /// * `body` - The message, with its buttons.
    /// * `expired` - Makes the message that takes its place when time is up.
    pub async fn ask<Kind: Send + Sync + 'static>(
        self: &Arc<Self>,
        asker: Asker<'_>,
        prompts: fn(&App) -> &Prompts<Kind>,
        pending: Kind,
        body: Object,
        expired: impl FnOnce(&App, &Kind) -> Option<Object> + Send + 'static,
    ) -> Result<(), Failure> {
        let id = asker.id();
        // Remembered before it's sent, so an answer that comes at once finds it.
        prompts(self).lock().insert(id, Arc::new(pending));
        let sent = match asker.send(self, body).await {
            Ok(sent) => sent,
            Err(failure) => {
                prompts(self).take(id);
                return Err(failure);
            }
        };
        let app = Arc::clone(self);
        tokio::spawn(async move {
            tokio::time::sleep(LIFETIME).await;
            let Some(pending) = prompts(&app).take(id) else {
                return;
            };
            let Some(body) = expired(&app, &pending) else {
                return;
            };
            let body = with_control_rows(body, Vec::new());
            // It may have been deleted, which leaves nothing to change.
            let _ = match sent {
                Sent::Reply(interaction) => app.discord.edit_reply(&interaction, &body, &[]).await,
                Sent::Message(channel_id, id) => {
                    app.discord.edit_message(channel_id, id, &body).await
                }
            };
        });
        Ok(())
    }
}

/// Makes the buttons that confirm something or don't.
pub fn confirm_row(confirm_id: &str, cancel_id: &str) -> Value {
    json!({
        "type": 1,
        "components": [
            { "type": 2, "style": 4, "label": "Confirm", "custom_id": confirm_id },
            { "type": 2, "style": 2, "label": "Cancel", "custom_id": cancel_id },
        ],
    })
}
