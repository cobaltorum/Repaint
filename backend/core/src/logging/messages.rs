//! Logs of messages that were deleted or edited.

use std::sync::Arc;

use repaint_config::logging::MessageEvent;
use repaint_responses::Object;

use super::{Category, Subject, changes::SHORT_LENGTH};
use crate::{
    app::App,
    discord::ReceivedMessage,
    handling::{Failure, Place},
    ids::{ChannelId, GuildId, MessageId},
    messages::Message,
    purge::Purged,
    settings::GuildSettings,
    text::shorten,
    transcripts::NewTranscript,
    variables::{iso, object},
};

const NO_TEXT: &str = "(No text content)";

fn logs(settings: &GuildSettings, event: MessageEvent) -> bool {
    let log = &settings.data.logging.messages;
    !log.destination.webhooks.is_empty() && log.events.contains(&event)
}

/// Whether a server leaves some members' messages out of the log.
fn has_member_exclusions(settings: &GuildSettings) -> bool {
    let log = &settings.data.logging.messages;
    !log.ignored_users.is_empty() || !log.ignored_roles.is_empty()
}

fn text_or(text: &str) -> &str {
    if text.is_empty() { NO_TEXT } else { text }
}

impl App {
    pub async fn log_deleted_message(
        &self,
        guild_id: GuildId,
        channel_id: ChannelId,
        id: MessageId,
    ) -> Result<(), Failure> {
        let settings = self.settings.guild(guild_id).await?;
        if !logs(&settings, MessageEvent::Delete) {
            return Ok(());
        }
        let message = self.messages.get(guild_id, id).await?;
        let author_id = message.as_ref().map(|message| message.author_id);
        let subject = Subject {
            user_id: author_id,
            is_bot: message.as_ref().is_some_and(|message| message.is_by_bot),
            channel_id: Some(channel_id),
            ..Subject::default()
        };
        if self.is_log_ignored(&settings, Category::Messages, subject) {
            return Ok(());
        }

        let replied = message.as_ref().and_then(|message| message.reference_id);
        let mut variables = message_variables(guild_id, channel_id, id);
        variables.extend(self.replied_variables(&settings, replied).await);
        let content = match &message {
            Some(message) => message.content.clone().unwrap_or_default(),
            None => {
                let why = self.messages.describe_missing(guild_id, id).await;
                why.to_owned()
            }
        };
        let urls = message.map(|message| message.attachment_urls.join("\n"));
        let urls = urls.unwrap_or_default();
        variables.extend(object!({
            "target_id": author_id.map_or_else(String::new, |id| id.to_string()),
            "target_mention": author_id
                .map_or_else(|| "Unknown author".to_owned(), |id| format!("<@{id}>")),
            "message_content": content,
            "message_content_short": text_or(&shorten(&content, SHORT_LENGTH)),
            "attachment_urls": urls,
            "attachment_urls_short": shorten(&urls, SHORT_LENGTH),
        }));
        self.send_event_log(&settings, Category::Messages, "message_delete", variables)
            .await;
        Ok(())
    }

    /// Stores a message's new text, and logs what it was.
    pub async fn log_edited_message(
        &self,
        guild_id: GuildId,
        message: &ReceivedMessage,
    ) -> Result<(), Failure> {
        let settings = self.settings.guild(guild_id).await?;
        let content = message.text().unwrap_or_default();
        let id = message.id;
        if !logs(&settings, MessageEvent::Update) {
            self.messages.update_content(guild_id, id, &content).await?;
            return Ok(());
        }
        let stored = self.messages.get(guild_id, id).await?;
        self.messages.update_content(guild_id, id, &content).await?;
        let before = stored
            .as_ref()
            .map(|stored| stored.content.clone().unwrap_or_default());
        if before.as_ref() == Some(&content) {
            return Ok(());
        }
        let author_id = message.author.id;
        let subject = Subject {
            user_id: Some(author_id),
            is_bot: message.is_by_bot(),
            channel_id: Some(message.channel_id),
            ..Subject::default()
        };
        if self.is_log_ignored(&settings, Category::Messages, subject) {
            return Ok(());
        }

        let replied = stored.and_then(|stored| stored.reference_id);
        let replied = replied.or_else(|| message.reference_id());
        let mut variables = message_variables(guild_id, message.channel_id, id);
        variables.extend(self.replied_variables(&settings, replied).await);
        let before = match before {
            Some(before) => before,
            None => {
                let why = self.messages.describe_missing(guild_id, id).await;
                why.to_owned()
            }
        };
        let urls = message.attachment_urls().join("\n");
        variables.extend(object!({
            "target_id": author_id,
            "target_mention": format!("<@{author_id}>"),
            "before": before,
            "before_short": text_or(&shorten(&before, SHORT_LENGTH)),
            "after": content,
            "after_short": shorten(text_or(&content), SHORT_LENGTH),
            "attachment_urls": urls,
            "attachment_urls_short": shorten(&urls, SHORT_LENGTH),
        }));
        self.send_event_log(&settings, Category::Messages, "message_update", variables)
            .await;
        Ok(())
    }

    /// Logs messages that something other than Repaint deleted together.
    pub async fn log_deleted_messages(
        self: &Arc<Self>,
        guild_id: GuildId,
        channel_id: ChannelId,
        ids: &[MessageId],
    ) -> Result<(), Failure> {
        let settings = self.settings.guild(guild_id).await?;
        if !logs(&settings, MessageEvent::BulkDelete)
            || self.is_channel_ignored(&settings, channel_id)
        {
            return Ok(());
        }
        let mut messages = self.messages.get_many(guild_id, ids).await?;
        messages.retain(|message| {
            message.channel_id == channel_id && !self.is_author_ignored(&settings, message)
        });
        // Whose the others were isn't known, so they may be ones to leave out.
        let has_exclusions = has_member_exclusions(&settings);
        let count = if has_exclusions {
            messages.len()
        } else {
            ids.len()
        };
        if count == 0 {
            return Ok(());
        }
        let new = NewTranscript {
            channel_id: Some(channel_id),
            title: "Messages deleted",
            messages: &messages,
            has_replied: !has_exclusions,
        };
        let operation = "Create a bulk-delete transcript.";
        let url = self.transcript(&settings, new, operation).await;
        self.send_bulk_log(
            &settings,
            channel_id,
            count,
            url.unwrap_or_default().as_deref(),
        )
        .await;
        Ok(())
    }

    /// Logs messages that Repaint deleted.
    pub async fn log_purge(
        &self,
        settings: &GuildSettings,
        channel_id: ChannelId,
        purged: &Purged,
        transcript: Option<&str>,
    ) -> Result<(), Failure> {
        if let [id] = *purged.ids {
            return self.log_deleted_message(settings.id, channel_id, id).await;
        }
        if purged.ids.is_empty()
            || !logs(settings, MessageEvent::BulkDelete)
            || self.is_channel_ignored(settings, channel_id)
        {
            return Ok(());
        }
        if !has_member_exclusions(settings) {
            self.send_bulk_log(settings, channel_id, purged.ids.len(), transcript)
                .await;
            return Ok(());
        }

        let shown: Vec<_> = purged
            .messages
            .iter()
            .filter(|message| !self.is_author_ignored(settings, message))
            .collect();
        if shown.is_empty() {
            return Ok(());
        }
        // The transcript is only linked when it shows nobody who's left out of the log.
        let mut is_shareable = shown.len() == purged.messages.len();
        if is_shareable && transcript.is_some() {
            let replied: Vec<_> = shown
                .iter()
                .filter_map(|message| message.reference_id)
                .collect();
            if !replied.is_empty() {
                let replied = self.messages.get_many(settings.id, &replied).await?;
                is_shareable = !replied.iter().any(|message| {
                    message.channel_id == channel_id && self.is_author_ignored(settings, message)
                });
            }
        }
        let transcript = transcript.filter(|_| is_shareable);
        self.send_bulk_log(settings, channel_id, shown.len(), transcript)
            .await;
        Ok(())
    }

    async fn send_bulk_log(
        &self,
        settings: &GuildSettings,
        channel_id: ChannelId,
        count: usize,
        transcript: Option<&str>,
    ) {
        let variables = object!({
            "channel_id": channel_id,
            "channel_mention": format!("<#{channel_id}>"),
            "count": count.to_string(),
            "transcript_url": transcript.unwrap_or_default(),
        });
        let event = "message_bulk_delete";
        self.send_event_log(settings, Category::Messages, event, variables)
            .await;
    }

    fn is_channel_ignored(&self, settings: &GuildSettings, channel_id: ChannelId) -> bool {
        let subject = Subject {
            channel_id: Some(channel_id),
            ..Subject::default()
        };
        self.is_log_ignored(settings, Category::Messages, subject)
    }

    fn is_author_ignored(&self, settings: &GuildSettings, message: &Message) -> bool {
        let subject = Subject {
            user_id: Some(message.author_id),
            channel_id: Some(message.channel_id),
            ..Subject::default()
        };
        self.is_log_ignored(settings, Category::Messages, subject)
    }

    /// Describes the message that one replied to, unless the log leaves it out.
    async fn replied_variables(&self, settings: &GuildSettings, id: Option<MessageId>) -> Object {
        let found = match id {
            Some(id) => self.messages.get(settings.id, id).await,
            None => Ok(None),
        };
        let message = found.unwrap_or_else(|error| {
            let place = Place::server(settings.id);
            self.report(&error.into(), "Load a message log reference.", place);
            None
        });
        let message = message.filter(|message| !self.is_author_ignored(settings, message));
        let Some(message) = message else {
            return object!({
                "has_reference": false,
                "reference_id": "",
                "reference_author_id": "",
                "reference_author_mention": "",
                "reference_channel_id": "",
                "reference_channel_mention": "",
                "reference_content": "",
                "reference_content_short": "",
                "reference_attachment_urls": "",
                "reference_attachment_urls_short": "",
                "reference_url": "",
                "reference_created_at": "",
            });
        };

        let content = message.content.unwrap_or_default();
        let urls = message.attachment_urls.join("\n");
        object!({
            "has_reference": true,
            "reference_id": message.id,
            "reference_author_id": message.author_id,
            "reference_author_mention": format!("<@{}>", message.author_id),
            "reference_channel_id": message.channel_id,
            "reference_channel_mention": format!("<#{}>", message.channel_id),
            "reference_content_short": shorten(text_or(&content), SHORT_LENGTH),
            "reference_content": content,
            "reference_attachment_urls_short": shorten(&urls, SHORT_LENGTH),
            "reference_attachment_urls": urls,
            "reference_url": message_url(settings.id, message.channel_id, message.id),
            "reference_created_at": iso(message.created_at),
        })
    }
}

/// Gets a message's link.
pub fn message_url(guild_id: GuildId, channel_id: ChannelId, id: MessageId) -> String {
    format!("https://discord.com/channels/{guild_id}/{channel_id}/{id}")
}

fn message_variables(guild_id: GuildId, channel_id: ChannelId, id: MessageId) -> Object {
    object!({
        "message_id": id,
        "channel_id": channel_id,
        "channel_mention": format!("<#{channel_id}>"),
        "message_url": message_url(guild_id, channel_id, id),
    })
}
