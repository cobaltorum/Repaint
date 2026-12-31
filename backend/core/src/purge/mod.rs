//! Deleting several messages at once.

mod request;

use std::{collections::HashMap, sync::Arc};

use jiff::Timestamp;

use crate::{
    app::App,
    audit_log::{Action, Actor, Event},
    handling::{Failure, Place},
    ids::{ChannelId, MessageId, UserId, created_at},
    messages::Message,
    settings::GuildSettings,
    transcripts::NewTranscript,
};

pub use request::{MAX_PURGE_COUNT, PURGE_BUTTONS, PURGE_FROM_BUTTONS, PurgeOrder, Purging};

/// The oldest a message can be to go with others, in milliseconds.
const MAX_AGE: i64 = 14 * 86_400_000;

/// The most messages that one request deletes.
const BATCH: usize = 100;

/// What to delete, and for whom.
pub struct Purge<'a> {
    pub channel_id: ChannelId,
    pub ids: Vec<MessageId>,
    /// What's known of them, for the transcript.
    pub messages: Vec<Message>,
    pub reason: &'a str,
    pub actor_id: UserId,
}

/// What made messages go, for their transcript and error reports.
#[derive(Clone, Copy)]
pub enum PurgeCause {
    Command,
    Punishment,
    QuickMute,
    QuickPurge,
}

impl PurgeCause {
    pub fn title(self) -> &'static str {
        match self {
            Self::Command => "Message purge",
            Self::Punishment => "Punishment purge",
            Self::QuickMute => "Quick mute purge",
            Self::QuickPurge => "Quick purge",
        }
    }
}

/// What was deleted.
#[derive(Debug, Default)]
pub struct Purged {
    pub ids: Vec<MessageId>,
    /// How many couldn't be.
    pub failed: usize,
    /// What's known of the deleted ones.
    pub messages: Vec<Message>,
}

/// Whether Discord still deletes a message together with others.
pub fn is_recent(id: MessageId) -> bool {
    Timestamp::now().as_millisecond() - created_at(id) < MAX_AGE
}

/// Splits messages into requests. No request can have only one, so the last takes one from the
/// one before if it must.
fn batches(ids: &[MessageId]) -> Vec<&[MessageId]> {
    let mut left = ids;
    let mut batches = Vec::new();
    while !left.is_empty() {
        let size = if left.len() == BATCH + 1 {
            BATCH - 1
        } else {
            left.len().min(BATCH)
        };
        let (batch, rest) = left.split_at(size);
        batches.push(batch);
        left = rest;
    }
    batches
}

impl App {
    /// Finds an author's latest messages in a channel, for a purge.
    ///
    /// # Arguments
    ///
    /// * `first` - A message that goes in any case, and counts toward the number.
    pub async fn latest_messages(
        &self,
        settings: &GuildSettings,
        channel_id: ChannelId,
        author_id: UserId,
        first: Option<MessageId>,
        count: usize,
    ) -> Result<(Vec<MessageId>, Vec<Message>), Failure> {
        let guild_id = settings.id;
        let limit = u32::try_from(count).unwrap_or(u32::MAX);
        let mut messages = self
            .messages
            .recent_by_author(guild_id, channel_id, author_id, limit)
            .await?;
        let others = messages.iter().map(|message| message.id);
        let others = others.filter(|id| Some(*id) != first);
        let ids: Vec<_> = first.into_iter().chain(others).take(count).collect();

        if let Some(id) = first
            && !messages.iter().any(|message| message.id == id)
        {
            let stored = self.messages.get(guild_id, id).await?;
            messages.extend(stored.filter(|message| message.channel_id == channel_id));
        }
        Ok((ids, messages))
    }

    /// Deletes messages, leaving out those that are too old or already being deleted.
    ///
    /// # Errors
    ///
    /// Returns an error when Discord refuses. Some may be gone by then.
    pub async fn purge(
        &self,
        settings: &GuildSettings,
        purge: Purge<'_>,
    ) -> Result<Purged, Failure> {
        let (channel_id, reason) = (purge.channel_id, Some(purge.reason));
        let recent = purge.ids.into_iter().filter(|id| is_recent(*id));
        let reservation = self.deletions.reserve(recent);
        // Reports about these name the moderator, not the author.
        self.deletions
            .announce(&reservation.ids, Some(purge.actor_id));

        let mut deleted = Vec::new();
        let mut failed = 0;
        let mut result = Ok::<_, Failure>(());
        if let [id] = *reservation.ids {
            match self.discord.delete_message(channel_id, id, reason).await {
                Err(error) if !error.is_not_found() => {
                    let place = Place {
                        channel_id: Some(channel_id),
                        ..Place::server(settings.id)
                    };
                    self.report(&error.into(), "Delete a message during a purge.", place);
                    failed = 1;
                }
                _ => deleted.push(id),
            }
        } else {
            for batch in batches(&reservation.ids) {
                let done = self.discord.delete_messages(channel_id, batch, reason);
                if let Err(error) = done.await {
                    result = Err(error.into());
                    break;
                }
                deleted.extend(batch);
            }
        }

        let left = reservation.ids.iter().copied();
        self.deletions
            .retract(left.filter(|id| !deleted.contains(id)));
        if failed == 0 && result.is_ok() {
            reservation.finish();
        }
        if !deleted.is_empty() {
            self.audit.record(Event {
                channel_id: Some(channel_id),
                count: i32::try_from(deleted.len()).ok(),
                reason: Some(purge.reason.to_owned()),
                ..Event::new(
                    settings.id,
                    Action::MessagesPurged,
                    Actor::moderator(purge.actor_id),
                )
            });
            let marked = self.messages.mark_deleted(settings.id, &deleted);
            if let Err(error) = marked.await {
                let place = Place {
                    channel_id: Some(channel_id),
                    ..Place::server(settings.id)
                };
                let operation = "Could not mark purged messages as deleted.";
                self.report(&error.into(), operation, place);
            }
        }
        result?;

        let mut known: HashMap<_, _> = purge
            .messages
            .into_iter()
            .map(|message| (message.id, message))
            .collect();
        let messages = deleted.iter().filter_map(|id| known.remove(id)).collect();
        Ok(Purged {
            ids: deleted,
            failed,
            messages,
        })
    }

    /// Makes a transcript of a purge and logs it.
    ///
    /// # Returns
    ///
    /// The transcript's link, if there is one. An error means that it couldn't be made.
    pub async fn record_purge(
        self: &Arc<Self>,
        settings: &Arc<GuildSettings>,
        channel_id: ChannelId,
        purged: &Purged,
        cause: PurgeCause,
    ) -> Result<Option<String>, ()> {
        let new = NewTranscript {
            channel_id: Some(channel_id),
            title: cause.title(),
            messages: &purged.messages,
            has_replied: true,
        };
        let (making, logging) = match cause {
            PurgeCause::Command => ("Create a purge transcript.", "Log a completed purge."),
            PurgeCause::Punishment => (
                "Create a transcript for a punishment purge.",
                "Log a completed punishment purge.",
            ),
            PurgeCause::QuickMute => (
                "Create a transcript for a quick mute purge.",
                "Log a completed quick mute purge.",
            ),
            PurgeCause::QuickPurge => (
                "Create a transcript for a quick purge.",
                "Log a completed quick purge.",
            ),
        };
        let url = self.transcript(settings, new, making).await;
        let link = url.as_ref().ok().and_then(Option::as_deref);
        self.log_purged(settings, channel_id, purged, link, logging)
            .await;
        url
    }

    /// Logs a purge, and reports it when that fails.
    async fn log_purged(
        &self,
        settings: &GuildSettings,
        channel_id: ChannelId,
        purged: &Purged,
        url: Option<&str>,
        operation: &str,
    ) {
        let logged = self.log_purge(settings, channel_id, purged, url);
        if let Err(failure) = logged.await {
            let place = Place {
                channel_id: Some(channel_id),
                ..Place::server(settings.id)
            };
            self.report(&failure, operation, place);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn never_leaves_one_message_alone() {
        let ids: Vec<_> = (1..=301).map(MessageId::new).collect();
        let sizes = |count: usize| -> Vec<_> {
            let batches = batches(&ids[..count]).into_iter();
            batches.map(<[_]>::len).collect()
        };
        assert_eq!(sizes(100), [100]);
        assert_eq!(sizes(101), [99, 2]);
        assert_eq!(sizes(301), [100, 100, 99, 2]);
    }
}
