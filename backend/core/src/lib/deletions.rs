//! Which messages Repaint deletes itself, so the events about them aren't taken for someone
//! else's doing. And who deleted the others.

use std::{
    collections::{HashMap, hash_map::Entry},
    sync::{Arc, Mutex},
    time::Duration,
};

use futures_util::{
    FutureExt,
    future::{BoxFuture, Shared},
};
use jiff::Timestamp;
use repaint_database::tables::MessageDeletionSource;
use tokio::{sync::watch, time::Instant};
use twilight_model::{
    guild::Permissions,
    id::{Id, marker::AuditLogEntryMarker},
};

use crate::{
    app::App,
    lib::{
        discord::DeletionEntry,
        error_log::{Problem, Report},
        utils::{ChannelId, GuildId, MessageId, UserId, created_at, lock},
    },
};

/// How long after a deletion its event can still arrive.
const RESERVED_FOR: Duration = Duration::from_secs(120);

/// How long Repaint is known to be deleting a message.
const ANNOUNCED: Duration = Duration::from_secs(30);

/// Whether a deletion was handled, or none while it's going on.
type Progress = Option<bool>;

#[derive(Default)]
pub struct Deletions {
    reserved: Mutex<HashMap<MessageId, Reserved>>,
    announced: Mutex<HashMap<MessageId, Announced>>,
    attributing: Attributing,
}

struct Reserved {
    progress: watch::Receiver<Progress>,
    /// None while the deletion goes on.
    ends: Option<Instant>,
}

/// Who had Repaint delete a message.
struct Announced {
    /// None when it was Repaint's own idea.
    actor_id: Option<UserId>,
    ends: Instant,
}

/// Messages that are being deleted and logged together. Dropping it without finishing leaves
/// them to their events.
pub struct Reservation<'a> {
    deletions: &'a Deletions,
    pub ids: Vec<MessageId>,
    progress: watch::Sender<Progress>,
}

impl Deletions {
    /// Takes over deleting messages, except those that are already being deleted.
    pub fn reserve(&self, ids: impl IntoIterator<Item = MessageId>) -> Reservation<'_> {
        let (progress, watching) = watch::channel(None);
        let mut reserved = lock(&self.reserved);
        let now = Instant::now();
        reserved.retain(|_, known| known.ends.is_none_or(|ends| ends > now));

        let mut own = Vec::new();
        for id in ids {
            reserved.entry(id).or_insert_with(|| {
                own.push(id);
                Reserved {
                    progress: watching.clone(),
                    ends: None,
                }
            });
        }
        drop(reserved);

        Reservation {
            deletions: self,
            ids: own,
            progress,
        }
    }

    /// Leaves out the messages that Repaint deleted and logged itself. Waits for those it's
    /// still deleting.
    pub async fn without_own(&self, ids: &[MessageId]) -> Vec<MessageId> {
        let known: Vec<_> = {
            let reserved = lock(&self.reserved);
            let progress = |id| {
                reserved
                    .get(id)
                    .map(|known: &Reserved| known.progress.clone())
            };
            ids.iter().map(progress).collect()
        };

        let mut left = Vec::new();
        for (id, progress) in ids.iter().zip(known) {
            let is_handled = match progress {
                Some(mut progress) => {
                    let done = progress.wait_for(Option::is_some).await;
                    done.is_ok_and(|done| *done == Some(true))
                }
                None => false,
            };

            if !is_handled {
                left.push(*id);
            }
        }

        left
    }

    /// Notes that Repaint is about to delete messages, and for whom, so reports about them can
    /// say so.
    pub fn announce(&self, ids: &[MessageId], actor_id: Option<UserId>) {
        let mut announced = lock(&self.announced);
        let now = Instant::now();
        announced.retain(|_, known| known.ends > now);
        let ends = now + ANNOUNCED;
        announced.extend(ids.iter().map(|id| (*id, Announced { actor_id, ends })));
    }

    /// Takes that back for messages that weren't deleted.
    pub fn retract(&self, ids: impl IntoIterator<Item = MessageId>) {
        let mut announced = lock(&self.announced);
        for id in ids {
            announced.remove(&id);
        }
    }
}

impl Reservation<'_> {
    /// Notes that the deletion was logged, so its events have nothing left to do.
    pub fn finish(self) {
        let mut reserved = lock(&self.deletions.reserved);
        let ends = Instant::now() + RESERVED_FOR;
        for id in &self.ids {
            if let Some(known) = reserved.get_mut(id) {
                known.ends = Some(ends);
            }
        }
        self.progress.send_replace(Some(true));
    }
}

impl Drop for Reservation<'_> {
    fn drop(&mut self) {
        if self.progress.borrow().is_some() {
            return;
        }
        let mut reserved = lock(&self.deletions.reserved);
        for id in &self.ids {
            reserved.remove(id);
        }
        self.progress.send_replace(Some(false));
    }
}

// Working out who deleted a message, which Discord doesn't say.

/// How long the same answer is given for a message.
const REMEMBERED: Duration = Duration::from_secs(30);

/// How long before a deletion a ban can have caused it, in milliseconds.
const BEFORE_BAN: i64 = 60_000;

/// How long after a deletion its ban can still arrive, in milliseconds.
const AFTER_BAN: i64 = 10_000;

/// How long Discord takes to write a deletion into its audit log, in milliseconds.
const DELAY: i64 = 1_500;

/// How far from a deletion an entry about only it can be, in milliseconds.
const FRESH: std::ops::RangeInclusive<i64> = -3_000..=1_500;

/// How long entries and what was read from them are remembered, in milliseconds.
const CLAIMS_KEPT: i64 = 600_000;

/// Who deleted a message, or what.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Attribution {
    pub source: MessageDeletionSource,
    pub actor_id: Option<UserId>,
}

/// A message someone deleted.
#[derive(Clone, Copy, Debug)]
pub struct Deleted {
    pub guild_id: GuildId,
    pub channel_id: ChannelId,
    pub id: MessageId,
    pub author_id: Option<UserId>,
    /// In milliseconds since 1970.
    pub at: i64,
    pub is_bulk: bool,
}

type Working = Shared<BoxFuture<'static, Attribution>>;
type Reading = Shared<BoxFuture<'static, Option<Arc<Vec<DeletionEntry>>>>>;

#[derive(Default)]
struct Attributing {
    /// Bans, by who was banned.
    bans: Mutex<HashMap<(GuildId, UserId), RecentBan>>,
    /// What was worked out lately. Asking again would find its audit log entry used up.
    known: Mutex<HashMap<MessageId, (Working, Instant)>>,
    /// The audit log entries that Discord sent lately.
    entries: Mutex<HashMap<GuildId, Vec<DeletionEntry>>>,
    /// How many deletions of each entry are explained, and when that was.
    claims: Mutex<HashMap<Id<AuditLogEntryMarker>, (u64, i64)>>,
    /// Audit logs that are being read, with when that started.
    reading: Mutex<HashMap<GuildId, (i64, Reading)>>,
}

#[derive(Clone, Copy)]
struct RecentBan {
    at: i64,
    executor_id: Option<UserId>,
}

impl Deletions {
    /// Notes a ban, since it may delete messages.
    pub fn observe_ban(&self, guild_id: GuildId, user_id: UserId, executor_id: Option<UserId>) {
        let now = Timestamp::now().as_millisecond();
        let mut bans = lock(&self.attributing.bans);
        bans.retain(|_, ban| now - ban.at <= BEFORE_BAN);

        // The ban and its audit log entry arrive in any order.
        let ban = bans.entry((guild_id, user_id)).or_insert(RecentBan {
            at: now,
            executor_id: None,
        });
        ban.executor_id = executor_id.or(ban.executor_id);
    }

    /// Notes an entry of a server's audit log about deleted messages.
    pub fn observe_entry(&self, guild_id: GuildId, entry: DeletionEntry) {
        let oldest = Timestamp::now().as_millisecond() - CLAIMS_KEPT;
        let mut entries = lock(&self.attributing.entries);
        entries.retain(|_, entries| {
            entries.retain(|entry| created_at(entry.id) >= oldest);
            !entries.is_empty()
        });
        entries.entry(guild_id).or_default().push(entry);
    }

    fn take_announced(&self, id: MessageId) -> Option<Attribution> {
        let known = lock(&self.announced).remove(&id)?;
        let source = match known.actor_id {
            Some(_) => MessageDeletionSource::Reviewer,
            None => MessageDeletionSource::Repaint,
        };
        (known.ends > Instant::now()).then_some(Attribution {
            source,
            actor_id: known.actor_id,
        })
    }

    /// Finds an entry with a deletion that nothing explains yet, and gets who did it.
    ///
    /// # Arguments
    ///
    /// * `is_current` - Whether the entries were just read. Discord raises an entry's count
    ///   without saying so, so one it sent earlier may be outdated.
    fn claim(
        &self,
        entries: &[DeletionEntry],
        message: &Deleted,
        is_current: bool,
    ) -> Option<UserId> {
        let now = Timestamp::now().as_millisecond();
        let mut claims = lock(&self.attributing.claims);
        claims.retain(|_, (_, at)| now - *at <= CLAIMS_KEPT);
        let mut newest: Vec<_> = entries.iter().collect();
        newest.sort_by_key(|entry| std::cmp::Reverse(created_at(entry.id)));

        for entry in newest {
            let is_fresh = is_fresh(entry, message);
            let (explained, at) = match claims.entry(entry.id) {
                Entry::Occupied(known) => known.into_mut(),
                Entry::Vacant(_) if !is_current && !is_fresh => continue,
                Entry::Vacant(new) => new.insert((if is_fresh { 0 } else { entry.count }, now)),
            };
            if let Some(executor_id) = entry.executor_id.filter(|_| entry.count > *explained) {
                *explained += 1;
                *at = now;
                return Some(executor_id);
            }
        }

        None
    }

    fn is_claimed(&self, entry: &DeletionEntry) -> bool {
        lock(&self.attributing.claims).contains_key(&entry.id)
    }
}

fn is_about(entry: &DeletionEntry, author_id: UserId, message: &Deleted) -> bool {
    entry.author_id == author_id && entry.channel_id == message.channel_id
}

fn is_fresh(entry: &DeletionEntry, message: &Deleted) -> bool {
    FRESH.contains(&(created_at(entry.id) - message.at))
}

impl App {
    /// Finds who deleted a message, as well as that can be known. Takes a moment, since the audit
    /// log is slower than the deletion.
    pub async fn attribute_deletion(self: &Arc<Self>, message: Deleted) -> Attribution {
        let working = {
            let mut known = lock(&self.deletions.attributing.known);
            let now = Instant::now();
            known.retain(|_, (_, ends)| *ends > now);
            let (working, _) = known.entry(message.id).or_insert_with(|| {
                let app = Arc::clone(self);
                let working = async move { app.find_deleter(message).await };
                (working.boxed().shared(), now + REMEMBERED)
            });

            working.clone()
        };

        working.await
    }

    async fn find_deleter(self: &Arc<Self>, message: Deleted) -> Attribution {
        use MessageDeletionSource::{Author, Ban, Bot, Moderator, Unknown};
        if let Some(announced) = self.deletions.take_announced(message.id) {
            return announced;
        }

        // The audit log can't tie messages that went together to one of them.
        let author_id = message.author_id.filter(|_| !message.is_bulk);
        let deleter_id = match author_id {
            Some(author_id) if self.can_read_audit_log(message.guild_id).await => {
                self.read_deleter(author_id, &message).await
            }
            _ => None,
        };

        // Repaint may have deleted it while the audit log was read.
        if let Some(announced) = self.deletions.take_announced(message.id) {
            return announced;
        }

        let by = |source, actor_id| Attribution { source, actor_id };
        if let Some(id) = deleter_id.filter(|id| Some(*id) != message.author_id) {
            let deleter = self.discord.user(id).await.ok().flatten();
            let is_bot = deleter.is_some_and(|deleter| deleter.bot);
            return by(if is_bot { Bot } else { Moderator }, Some(id));
        }
        if let Some(executor_id) = self.find_ban(&message).await {
            return by(Ban, executor_id);
        }

        // The audit log was read and names nobody else.
        by(
            if deleter_id.is_some() {
                Author
            } else {
                Unknown
            },
            None,
        )
    }

    async fn can_read_audit_log(&self, guild_id: GuildId) -> bool {
        // Without knowing its own permissions, Repaint tries.
        let Ok(myself) = self.myself(guild_id).await else {
            return true;
        };

        let permissions = self.cache.permissions(guild_id, &myself);
        let can_read = permissions.contains(Permissions::VIEW_AUDIT_LOG);
        if !can_read {
            let operation = "Find who deleted a reported message.";
            let report = Report::new(guild_id, Problem::AuditLogUnreadable, operation);
            self.errors.record(report);
        }

        can_read
    }

    /// Reads from the audit log who deleted a message.
    ///
    /// # Returns
    ///
    /// The author when the log names nobody, or none when that can't be said.
    async fn read_deleter(
        self: &Arc<Self>,
        author_id: UserId,
        message: &Deleted,
    ) -> Option<UserId> {
        let delay = message.at + DELAY - Timestamp::now().as_millisecond();
        tokio::time::sleep(Duration::from_millis(delay.max(0) as u64)).await;

        let deletions = &self.deletions;
        let about = |entries: &[DeletionEntry]| -> Vec<_> {
            let entries = entries
                .iter()
                .filter(|entry| is_about(entry, author_id, message));
            entries.cloned().collect()
        };

        let received = lock(&deletions.attributing.entries)
            .get(&message.guild_id)
            .map(|entries| about(entries))
            .unwrap_or_default();
        if let Some(id) = deletions.claim(&received, message, false) {
            return Some(id);
        }

        let read = about(&self.read_deletions(message).await?);

        // An older entry nobody saw yet may count this deletion or not.
        let is_unclear = read
            .iter()
            .any(|entry| !deletions.is_claimed(entry) && !is_fresh(entry, message));
        if let Some(id) = deletions.claim(&read, message, true) {
            return Some(id);
        }

        (!is_unclear).then_some(author_id)
    }

    /// Reads the latest entries about deleted messages, once for all that wait for them.
    async fn read_deletions(
        self: &Arc<Self>,
        message: &Deleted,
    ) -> Option<Arc<Vec<DeletionEntry>>> {
        let guild_id = message.guild_id;
        let reading = {
            let mut reading = lock(&self.deletions.attributing.reading);
            let known = reading.get(&guild_id);
            match known.filter(|(started, _)| *started >= message.at + DELAY) {
                Some((_, known)) => known.clone(),
                None => {
                    let app = Arc::clone(self);
                    let started = Timestamp::now().as_millisecond();
                    let read = async move {
                        let entries = app.discord.deletion_entries(guild_id).await;
                        let mut reading = lock(&app.deletions.attributing.reading);
                        if reading.get(&guild_id).is_some_and(|(at, _)| *at == started) {
                            reading.remove(&guild_id);
                        }
                        entries.ok().map(Arc::new)
                    };

                    let read = read.boxed().shared();
                    reading.insert(guild_id, (started, read.clone()));

                    read
                }
            }
        };

        reading.await
    }

    /// Finds the ban that deleted a message, and gets who banned its author if that's known.
    async fn find_ban(&self, message: &Deleted) -> Option<Option<UserId>> {
        let author_id = message.author_id?;
        let ban = {
            let bans = lock(&self.deletions.attributing.bans);
            bans.get(&(message.guild_id, author_id)).copied()
        };
        let causes = message.at - BEFORE_BAN..=message.at + AFTER_BAN;
        if let Some(ban) = ban.filter(|ban| causes.contains(&ban.at)) {
            return Some(ban.executor_id);
        }

        // Someone who's banned can't delete their own messages, so a ban explains it.
        let ban = self.discord.ban(message.guild_id, author_id).await;

        ban.ok().flatten().map(|_| None)
    }

    /// Deletes a message for someone, so its report can say who it was.
    pub async fn delete_for(
        &self,
        actor_id: Option<UserId>,
        channel_id: ChannelId,
        id: MessageId,
    ) -> Result<(), crate::lib::discord::DiscordError> {
        self.deletions.announce(&[id], actor_id);
        let deleted = self.discord.delete_message(channel_id, id, None).await;
        if deleted.is_err() {
            self.deletions.retract([id]);
        }
        deleted
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn leaves_events_to_whoever_deletes() {
        let deletions = Deletions::default();
        let ids: Vec<MessageId> = [1, 2, 3].map(MessageId::new).into();
        let first = deletions.reserve(ids[..2].iter().copied());
        let second = deletions.reserve(ids[1..].iter().copied());
        assert_eq!(second.ids, ids[2..]);

        first.finish();
        drop(second);

        assert_eq!(deletions.without_own(&ids).await, ids[2..]);
    }
}
