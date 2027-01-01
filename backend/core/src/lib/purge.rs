//! Deleting several messages at once.

use std::{
    collections::{HashMap, HashSet},
    sync::Arc,
};

use jiff::Timestamp;
use repaint_responses::{Object, Rendered, with_control_rows};

use crate::{
    app::App,
    lib::{
        audit_log::{Action, Actor, Event},
        cache::Member,
        handling::{Asker, Failure, Place, Prompts, Reply, confirm_row},
        infractions::PURGE_PERMISSIONS,
        logging::message_url,
        messages::{AuthorSearch, ChannelSearch, Message},
        settings::GuildSettings,
        transcripts::NewTranscript,
        utils::{Busy, ChannelId, GuildId, MessageId, UserId, created_at, first_id_at},
        variables::{member_variables, object},
    },
};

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
        let others = messages
            .iter()
            .map(|message| message.id)
            .filter(|id| Some(*id) != first);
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
        let channel_id = purge.channel_id;
        let reason = Some(purge.reason);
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

// Deleting messages that a moderator asks for, in one channel or across the server.

/// The most messages one purge deletes.
pub const MAX_PURGE_COUNT: usize = 1_000;

/// The most that are deleted without asking first.
const UNCONFIRMED: usize = 100;

/// The most that a purge from a message's menu deletes.
const MENU_COUNT: usize = 100;

/// The most channels a purge of the whole server deletes in, and the most messages in each.
const MAX_CHANNELS: usize = 10;
const MAX_PER_CHANNEL: usize = 100;

/// The most pages of stored messages such a purge reads, and how long each is.
// shortcut: someone who sent over 10,000 messages in a few channels may keep older ones
// elsewhere, raise it if that comes up.
const MAX_PAGES: usize = 10;
const PAGE_SIZE: u32 = 1_000;

/// How far back it looks, in milliseconds. It's a minute less than Discord's two weeks, so no
/// message gets too old between being found and deleted.
const WINDOW: i64 = 14 * 86_400_000 - 60_000;

/// How the IDs of the buttons that confirm a purge start.
pub const PURGE_BUTTONS: &str = "purge:";
pub const PURGE_FROM_BUTTONS: &str = "purge-from:";

/// Where messages are being deleted right now.
#[derive(Default)]
pub struct Purging {
    channels: Busy<ChannelId>,
    servers: Busy<GuildId>,
    pub prompts: Prompts<PurgeOrder>,
}

/// Which messages a moderator wants gone.
#[derive(Clone)]
pub struct PurgeOrder {
    pub count: usize,
    /// None for the whole server, which needs a user.
    pub channel_id: Option<ChannelId>,
    /// Only messages from them.
    pub user_id: Option<UserId>,
    /// Only messages older than this one.
    pub before_id: MessageId,
    /// The oldest message that goes.
    pub from_id: Option<MessageId>,
    pub executor: Arc<Member>,
    pub settings: Arc<GuildSettings>,
}

impl PurgeOrder {
    /// Makes what a purge from a message's menu asks for.
    pub fn from_message(
        settings: &Arc<GuildSettings>,
        executor: &Arc<Member>,
        channel_id: ChannelId,
        from_id: MessageId,
        before_id: MessageId,
        user_id: Option<UserId>,
    ) -> Self {
        Self {
            count: MENU_COUNT,
            channel_id: Some(channel_id),
            user_id,
            before_id,
            from_id: Some(from_id),
            executor: Arc::clone(executor),
            settings: Arc::clone(settings),
        }
    }

    fn place(&self) -> Place<'static> {
        Place {
            channel_id: self.channel_id,
            command: Some("purge"),
            ..Place::server(self.settings.id)
        }
    }

    fn reason(&self) -> String {
        let user = &self.executor.user;
        format!("Purge issued by @{} ({})", user.username, user.id)
    }
}

/// Messages to delete.
struct Selection {
    messages: Vec<Message>,
    /// Whether there are more than may be deleted at once.
    has_more: bool,
}

impl App {
    fn purge_variables(&self, order: &PurgeOrder) -> Object {
        let guild_id = order.settings.id;
        let mut variables = member_variables("executor", &self.cache, guild_id, &order.executor);
        variables.extend(object!({
            "channel_id": order.channel_id,
            "channel_mention": order.channel_id.map(|id| format!("<#{id}>")),
            "user_id": order.user_id,
            "user_mention": order.user_id.map(|id| format!("<@{id}>")),
            "purge_requested": order.count,
            "purge_scanned": 0,
        }));

        variables
    }

    /// Deletes messages, or asks first when they're many.
    pub async fn start_purge(
        self: &Arc<Self>,
        order: PurgeOrder,
        asker: Asker<'_>,
    ) -> Result<Reply, Failure> {
        if order.count <= UNCONFIRMED {
            return self.run_purge(&order).await;
        }

        let settings = Arc::clone(&order.settings);
        let mut variables = self.purge_variables(&order);
        let (selected, kind) = if let Some(channel_id) = order.channel_id {
            if let Some(refusal) = self.refuse_purge(&order, channel_id).await? {
                return Ok(refusal);
            }
            let selection = self.select_messages(&order, channel_id).await;
            (selection.map(|selection| selection.messages), "")
        } else {
            (self.select_in_server(&order).await, "server_")
        };

        let selected = match selected {
            None => return settings.reply(&format!("purge.{kind}history_failed"), variables),
            Some(selected) if selected.is_empty() => {
                return settings.reply(&format!("purge.{kind}no_matches"), variables);
            }
            Some(selected) => selected,
        };

        let channels: HashSet<_> = selected.iter().map(|message| message.channel_id).collect();
        variables.remove("purge_scanned");
        variables.extend(object!({
            "purge_selected": selected.len(),
            "purge_channels": channels.len(),
        }));
        let reply = settings.reply("purge.confirm", variables)?;
        let Some(Rendered::Ready { body, .. }) = reply.message else {
            return Ok(reply);
        };

        let button = |answer: &str| format!("{PURGE_BUTTONS}{answer}:{}", asker.id());
        let row = confirm_row("Delete", &button("confirm"), &button("cancel"));
        let body = with_control_rows(body, vec![row]);
        let prompts: fn(&App) -> &Prompts<PurgeOrder> = |app| &app.purging.prompts;
        self.ask(asker, prompts, order, body, |app, order| {
            let settings = &order.settings;
            let variables = member_variables("executor", &app.cache, settings.id, &order.executor);
            match settings.render("purge.expired", variables) {
                Ok(Rendered::Ready { body, .. }) => Some(body),
                _ => None,
            }
        })
        .await?;

        Ok(Reply::none())
    }

    pub async fn run_purge(self: &Arc<Self>, order: &PurgeOrder) -> Result<Reply, Failure> {
        match order.channel_id {
            Some(channel_id) => self.purge_channel(order, channel_id).await,
            None => self.purge_server(order).await,
        }
    }

    /// Asks whether to delete a message and those after it.
    pub async fn ask_to_purge_from(&self, order: &PurgeOrder) -> Result<Reply, Failure> {
        let settings = &order.settings;
        let (Some(channel_id), Some(from_id)) = (order.channel_id, order.from_id) else {
            return settings.reply("purge.invalid_channel", object!({}));
        };
        if let Some(refusal) = self.refuse_purge(order, channel_id).await? {
            return Ok(refusal);
        }

        let mut variables = self.purge_variables(order);
        if !is_recent(from_id) {
            return settings.reply("purge.no_matches", variables);
        }
        let Some(selection) = self.select_messages(order, channel_id).await else {
            return settings.reply("purge.history_failed", variables);
        };

        let count = selection.messages.len();
        if count == 0 {
            return settings.reply("purge.no_matches", variables);
        }

        variables.extend(object!({
            "purge_scanned": count,
            "purge_selected": count,
            "purge_is_full": selection.has_more,
            "message_url": message_url(settings.id, channel_id, from_id),
        }));
        let mut state = format!("{from_id}:{}", order.before_id);
        if let Some(id) = order.user_id {
            state = format!("{state}:{id}");
        }

        let button = |answer: &str| format!("{PURGE_FROM_BUTTONS}{answer}:{state}");
        let row = confirm_row("Delete", &button("confirm"), &button("cancel"));
        let reply = settings.reply("purge.from_confirm", variables)?;

        Ok(reply.with_rows(vec![row]))
    }

    /// Finds what keeps messages from being deleted in a channel.
    async fn refuse_purge(
        &self,
        order: &PurgeOrder,
        channel_id: ChannelId,
    ) -> Result<Option<Reply>, Failure> {
        let settings = &order.settings;
        let channel = self
            .discord
            .channel(settings.id, channel_id)
            .await
            .ok()
            .flatten();
        if !channel.is_some_and(|channel| channel.has_messages()) {
            return settings
                .reply("purge.invalid_channel", object!({}))
                .map(Some);
        }

        let myself = self.myself(settings.id).await.ok();
        let key = if !self.can_purge(settings.id, channel_id, &order.executor) {
            "purge.permission_denied"
        } else if !myself.is_some_and(|me| self.can_purge(settings.id, channel_id, &me)) {
            "purge.bot_permission_denied"
        } else {
            return Ok(None);
        };

        settings.reply(key, self.purge_variables(order)).map(Some)
    }

    fn can_purge(&self, guild_id: GuildId, channel_id: ChannelId, member: &Member) -> bool {
        let permissions = self.cache.channel_permissions(guild_id, channel_id, member);
        permissions.is_some_and(|permissions| permissions.contains(PURGE_PERMISSIONS))
    }

    async fn purge_channel(
        self: &Arc<Self>,
        order: &PurgeOrder,
        channel_id: ChannelId,
    ) -> Result<Reply, Failure> {
        let settings = &order.settings;
        if let Some(refusal) = self.refuse_purge(order, channel_id).await? {
            return Ok(refusal);
        }

        let mut variables = self.purge_variables(order);
        let Some(_working) = self.purging.channels.start(channel_id) else {
            return settings.reply("purge.busy", variables);
        };
        let Some(Selection { messages, .. }) = self.select_messages(order, channel_id).await else {
            return settings.reply("purge.history_failed", variables);
        };

        variables.extend(object!({ "purge_scanned": messages.len() }));
        if messages.is_empty() {
            return settings.reply("purge.no_matches", variables);
        }

        let operation = "Bulk-delete messages during a purge.";
        let Some(purged) = self
            .delete_selected(order, channel_id, messages, operation)
            .await
        else {
            return settings.reply("purge.failed", variables);
        };

        let url = self
            .record_purge(settings, channel_id, &purged, PurgeCause::Command)
            .await;
        variables.extend(object!({
            "purge_deleted": purged.ids.len(),
            "purge_failed": purged.failed,
            "transcript_failed": url.is_err(),
            "transcript_url": url.unwrap_or_default(),
        }));

        settings.reply("purge.done", variables)
    }

    /// Deletes messages, or gets none when Discord refuses, which is reported.
    async fn delete_selected(
        &self,
        order: &PurgeOrder,
        channel_id: ChannelId,
        messages: Vec<Message>,
        operation: &str,
    ) -> Option<Purged> {
        let purge = Purge {
            channel_id,
            ids: messages.iter().map(|message| message.id).collect(),
            messages,
            reason: &order.reason(),
            actor_id: order.executor.id(),
        };

        match self.purge(&order.settings, purge).await {
            Ok(purged) => Some(purged),
            Err(failure) => {
                let place = Place {
                    channel_id: Some(channel_id),
                    ..order.place()
                };
                self.report(&failure, operation, place);
                None
            }
        }
    }

    /// Deletes someone's messages in every channel.
    async fn purge_server(self: &Arc<Self>, order: &PurgeOrder) -> Result<Reply, Failure> {
        let settings = &order.settings;
        let guild_id = settings.id;
        let mut variables = self.purge_variables(order);
        let Some(_working) = self.purging.servers.start(guild_id) else {
            return settings.reply("purge.server_busy", variables);
        };
        let Some(selected) = self.select_in_server(order).await else {
            return settings.reply("purge.server_history_failed", variables);
        };

        variables.extend(object!({ "purge_scanned": selected.len() }));
        if selected.is_empty() {
            return settings.reply("purge.server_no_matches", variables);
        }

        let mut channels: Vec<(ChannelId, Vec<Message>)> = Vec::new();
        for message in selected {
            let id = message.channel_id;
            match channels.iter_mut().find(|(known, _)| *known == id) {
                Some((_, messages)) => messages.push(message),
                None => channels.push((id, vec![message])),
            }
        }

        let myself = self.myself(guild_id).await.ok();
        let mut purges = Vec::new();
        let mut working = Vec::new();
        let mut skipped_channels = 0;
        let mut failed = 0;
        for (channel_id, messages) in channels {
            let count = messages.len();
            let channel = self
                .discord
                .channel(guild_id, channel_id)
                .await
                .ok()
                .flatten();

            let is_allowed = channel.is_some_and(|channel| channel.has_messages())
                && self.can_purge(guild_id, channel_id, &order.executor)
                && myself
                    .as_ref()
                    .is_some_and(|me| self.can_purge(guild_id, channel_id, me));
            let started = is_allowed.then(|| self.purging.channels.start(channel_id));
            let Some(started) = started.flatten() else {
                skipped_channels += 1;
                failed += count;
                continue;
            };

            working.push(started);
            let operation = "Bulk-delete messages during a server-wide purge.";

            match self
                .delete_selected(order, channel_id, messages, operation)
                .await
            {
                Some(purged) => purges.push((channel_id, purged)),
                None => failed += count,
            }
        }

        // There's one transcript for all channels, which it groups the messages by.
        let mut deleted: Vec<_> = purges
            .iter()
            .flat_map(|(_, purged)| &purged.messages)
            .cloned()
            .collect();
        deleted.sort_unstable_by_key(|message| message.id);
        let new = NewTranscript {
            channel_id: None,
            title: PurgeCause::Command.title(),
            messages: &deleted,
            has_replied: true,
        };

        let operation = "Create a server-wide purge transcript.";
        let url = self.transcript(settings, new, operation).await;
        let link = url.as_ref().ok().and_then(Option::as_deref);
        for (channel_id, purged) in &purges {
            let operation = "Log a completed server-wide purge.";
            self.log_purged(settings, *channel_id, purged, link, operation)
                .await;
        }

        let total = |count: fn(&Purged) -> usize| -> usize {
            purges.iter().map(|(_, purged)| count(purged)).sum()
        };
        variables.extend(object!({
            "purge_deleted": total(|purged| purged.ids.len()),
            "purge_failed": total(|purged| purged.failed) + failed,
            "purge_channels": total(|purged| usize::from(!purged.ids.is_empty())),
            "purge_skipped_channels": skipped_channels,
            "transcript_url": link,
            "transcript_failed": url.is_err(),
        }));

        settings.reply("purge.server_done", variables)
    }

    /// Finds what to delete in a channel, or gets none when that fails, which is reported.
    async fn select_messages(
        &self,
        order: &PurgeOrder,
        channel_id: ChannelId,
    ) -> Option<Selection> {
        let guild_id = order.settings.id;
        let count = order.count;
        let search = ChannelSearch {
            channel_id,
            author_id: order.user_id,
            from_id: order.from_id,
            before_id: order.before_id,
            // One more than it deletes, to tell whether any are left.
            limit: u32::try_from(count + 1).unwrap_or(u32::MAX),
        };

        let mut messages = match self.messages.search_channel(guild_id, &search).await {
            Ok(messages) => messages,
            Err(error) => {
                let operation = "Read message history for a purge.";
                self.report(&error.into(), operation, order.place());
                return None;
            }
        };

        // A server whose storage is full may not have the chosen message itself.
        if let Some(id) = order.from_id
            && messages.first().is_none_or(|message| message.id != id)
        {
            let message = self.discord.message(channel_id, id).await.ok().flatten();
            if let Some(message) = message {
                messages.insert(0, message.stored(guild_id));
            }
        }

        let has_more = messages.len() > count;
        messages.truncate(count);
        messages.retain(|message| is_recent(message.id));

        Some(Selection { messages, has_more })
    }

    /// Finds someone's messages in all channels, or gets none when that fails.
    async fn select_in_server(&self, order: &PurgeOrder) -> Option<Vec<Message>> {
        let author_ids: Vec<_> = order.user_id.into_iter().collect();
        let after_id = first_id_at(Timestamp::now().as_millisecond() - WINDOW);
        let mut selected = Vec::new();
        let mut taken: HashMap<ChannelId, usize> = HashMap::new();
        let mut before_id = order.before_id;
        for _ in 0..MAX_PAGES {
            let search = AuthorSearch {
                author_ids: &author_ids,
                channel_ids: &[],
                before_id: Some(before_id),
                after_id: Some(after_id),
                limit: PAGE_SIZE,
            };

            let guild_id = order.settings.id;
            let page = match self.messages.search_by_author(guild_id, &search).await {
                Ok(page) => page,
                Err(error) => {
                    let operation = "Read message history for a server-wide purge.";
                    self.report(&error.into(), operation, order.place());
                    return None;
                }
            };

            // shortcut: a page that's cut short because its messages are too old for the plan
            // ends the search, fine while they're kept longer than this looks back.
            let is_last = page.len() < PAGE_SIZE as usize;
            let oldest = page.last().map(|message| message.id);

            for message in page {
                if message.is_deleted || !is_recent(message.id) {
                    continue;
                }

                let id = message.channel_id;
                let count = taken.get(&id).copied().unwrap_or_default();
                let is_new = count == 0;
                if count >= MAX_PER_CHANNEL || is_new && taken.len() >= MAX_CHANNELS {
                    continue;
                }

                taken.insert(id, count + 1);
                selected.push(message);

                if selected.len() >= order.count {
                    return Some(selected);
                }
            }

            match oldest {
                Some(oldest) if !is_last => before_id = oldest,
                _ => break,
            }
        }

        Some(selected)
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
