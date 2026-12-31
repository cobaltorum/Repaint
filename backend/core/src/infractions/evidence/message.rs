//! Keeping what someone wrote as evidence.

use std::sync::Arc;

use repaint_database::tables::EvidenceKind;

use super::NewEvidence;
use crate::{
    app::App,
    discord::ReceivedMessage,
    handling::Place,
    ids::{ChannelId, MessageId, UserId},
    logging::messages::message_url,
    messages::AuthorSearch,
    settings::GuildSettings,
    transcripts::NewTranscript,
};

/// A message to keep, with those its author sent before it.
pub struct MessageEvidence {
    /// As Discord sent it, if it's still there.
    pub message: Option<ReceivedMessage>,
    pub id: MessageId,
    pub author_id: UserId,
    pub channel_id: ChannelId,
}

impl MessageEvidence {
    /// Makes a transcript, or links to the message when that isn't possible.
    pub async fn save(self, app: &Arc<App>, settings: &Arc<GuildSettings>) -> NewEvidence {
        let channel_id = self.channel_id;
        let limit = settings.data.infractions.message_evidence_count;
        let limit = usize::try_from(limit).unwrap_or(1);
        let search = AuthorSearch {
            author_ids: &[self.author_id],
            channel_ids: &[channel_id],
            // Only older ones are found, so this includes the message itself.
            before_id: Some(MessageId::new(self.id.get() + 1)),
            after_id: None,
            limit: limit as u32,
        };
        let found = app.messages.search_by_author(settings.id, &search).await;
        let mut messages = found.unwrap_or_else(|error| {
            let place = Place {
                channel_id: Some(channel_id),
                ..Place::server(settings.id)
            };
            let operation = "Find a message's history for evidence.";
            app.report(&error.into(), operation, place);
            Vec::new()
        });
        // An old message may not be stored anymore, but Discord just sent it.
        if let Some(message) = &self.message
            && !messages.iter().any(|stored| stored.id == self.id)
        {
            messages.insert(0, message.stored(settings.id));
            messages.truncate(limit);
        }

        let new = NewTranscript {
            channel_id: Some(channel_id),
            title: "Message evidence",
            messages: &messages,
            has_replied: true,
        };
        let operation = "Create a transcript for evidence.";
        let url = app.transcript(settings, new, operation).await;
        NewEvidence {
            kind: EvidenceKind::Link,
            content: url
                .unwrap_or_default()
                .unwrap_or_else(|| message_url(settings.id, channel_id, self.id)),
        }
    }
}
