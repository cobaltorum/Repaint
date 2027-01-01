//! Finds what users wrote, as a transcript and a text file.

use std::{
    collections::{BTreeSet, HashMap, HashSet},
    sync::Arc,
};

use tokio::time::{Duration, Instant, timeout_at};
use twilight_model::guild::Permissions;

use crate::{
    app::App,
    lib::{
        cache::Member,
        discord::File,
        handling::{Failure, Place, Reply},
        messages::{AuthorSearch, Message},
        settings::GuildSettings,
        transcripts::NewTranscript,
        utils::{ChannelId, GuildId, MessageId, UserId},
        variables::{member_variables, object},
    },
};

pub const MAX_SEARCH_COUNT: i64 = 500;
pub const MAX_SEARCH_USERS: usize = 5;
pub const MAX_SEARCH_CHANNELS: usize = 5;

const PAGE_SIZE: u32 = 100;
/// The most stored messages that are looked through.
const MAX_SCANNED: usize = 5_000;

const NEEDED: Permissions = Permissions::VIEW_CHANNEL.union(Permissions::READ_MESSAGE_HISTORY);

/// Which messages to find.
pub struct Search {
    pub user_ids: Vec<UserId>,
    pub count: i64,
    /// Empty for every channel that whoever asks can read.
    pub channel_ids: Vec<ChannelId>,
    /// Only messages older than this one.
    pub before_id: MessageId,
    /// Only messages newer than this one.
    pub after_id: Option<MessageId>,
    pub executor: Arc<Member>,
}

/// The channels someone can read, found out one by one.
struct Readable<'a> {
    app: &'a App,
    settings: &'a GuildSettings,
    executor: &'a Member,
    known: HashMap<ChannelId, bool>,
}

impl Readable<'_> {
    async fn has(&mut self, channel_id: ChannelId) -> bool {
        if let Some(known) = self.known.get(&channel_id) {
            return *known;
        }

        let guild_id = self.settings.id;
        let channel = self.app.discord.channel(guild_id, channel_id).await;
        let is_readable = channel.ok().flatten().is_some()
            && self.app.can_search(guild_id, channel_id, self.executor);
        self.known.insert(channel_id, is_readable);

        is_readable
    }
}

/// Writes a list with "and" before its last item.
fn join(items: &[String]) -> String {
    match items {
        [others @ .., last] if !others.is_empty() => format!("{} and {last}", others.join(", ")),
        _ => items.join(""),
    }
}

fn mentions(ids: &[ChannelId]) -> String {
    let mentions: Vec<_> = ids.iter().map(|id| format!("<#{id}>")).collect();
    join(&mentions)
}

fn ids<Id: ToString>(ids: &[Id]) -> String {
    let ids: Vec<_> = ids.iter().map(ToString::to_string).collect();
    ids.join(", ")
}

impl App {
    fn can_search(
        &self,
        guild_id: crate::lib::utils::GuildId,
        channel_id: ChannelId,
        member: &Member,
    ) -> bool {
        let permissions = self.cache.channel_permissions(guild_id, channel_id, member);
        permissions.is_some_and(|permissions| permissions.contains(NEEDED))
    }

    pub async fn search_messages(
        self: &Arc<Self>,
        settings: &Arc<GuildSettings>,
        search: Search,
    ) -> Result<Reply, Failure> {
        let guild_id = settings.id;
        let refuse = |why: &str| settings.reply(&format!("search_messages.{why}"), object!({}));
        if !(1..=MAX_SEARCH_COUNT).contains(&search.count) {
            return refuse("invalid_count");
        }
        if search
            .after_id
            .is_some_and(|after| after >= search.before_id)
        {
            return refuse("invalid_range");
        }
        if search.user_ids.len() > MAX_SEARCH_USERS {
            return refuse("invalid_user");
        }

        let channel_ids = &search.channel_ids;
        if channel_ids.len() > MAX_SEARCH_CHANNELS {
            return refuse("invalid_channel");
        }

        let has_channels = !channel_ids.is_empty();
        let users: Vec<_> = search
            .user_ids
            .iter()
            .map(|id| format!("<@{id}>"))
            .collect();
        let mut variables = member_variables("executor", &self.cache, guild_id, &search.executor);
        variables.extend(object!({
            "user_id": ids(&search.user_ids),
            "user_mention": join(&users),
            "user_count": search.user_ids.len(),
            "channel_id": has_channels.then(|| ids(channel_ids)),
            "channel_mention": has_channels.then(|| mentions(channel_ids)),
            "channel_count": channel_ids.len(),
            "search_requested": search.count,
        }));
        let mut denied = Vec::new();
        for id in channel_ids {
            let channel = self.discord.channel(guild_id, *id).await.ok().flatten();
            if !channel.is_some_and(|channel| channel.has_messages()) {
                return refuse("invalid_channel");
            }
            if !self.can_search(guild_id, *id, &search.executor) {
                denied.push(*id);
            }
        }

        if !denied.is_empty() {
            variables.extend(object!({ "denied_channel_mention": mentions(&denied) }));
            return settings.reply("search_messages.permission_denied", variables);
        }

        let mut readable = Readable {
            app: self,
            settings,
            executor: &search.executor,
            known: channel_ids.iter().map(|id| (*id, true)).collect(),
        };

        let found = self.find_messages(settings, &search, &mut readable).await;
        let (messages, replied) = match found {
            Ok(found) => found,
            Err(failure) => {
                let place = Place {
                    channel_id: channel_ids.first().copied(),
                    command: Some("search-messages"),
                    ..Place::server(guild_id)
                };
                self.report(&failure, "Search stored messages.", place);
                return settings.reply("search_messages.failed", variables);
            }
        };
        if messages.is_empty() {
            return settings.reply("search_messages.no_matches", variables);
        }

        let channels: HashSet<_> = messages.iter().map(|message| message.channel_id).collect();
        let new = NewTranscript {
            channel_id: messages
                .first()
                .map(|message| message.channel_id)
                .filter(|_| channels.len() == 1),
            title: "Message search",
            messages: &messages,
            has_replied: true,
        };

        let operation = "Create a message search transcript.";
        let url = self.transcript(settings, new, operation).await;
        variables.extend(object!({
            "search_found": messages.len(),
            "search_deleted": messages.iter().filter(|message| message.is_deleted).count(),
            "transcript_failed": url.is_err(),
            "transcript_url": url.unwrap_or_default(),
        }));
        let mut reply = settings.reply("search_messages.done", variables)?;
        if settings.has_attachment("search_messages.done", "messages_file") {
            let text = self.search_file(guild_id, &messages, &replied).await;
            let users: Vec<_> = search.user_ids.iter().map(ToString::to_string).collect();
            reply.files.push(File {
                name: format!("messages-{}.txt", users.join("-")),
                data: text.into_bytes(),
                content_type: Some("text/plain; charset=utf-8".to_owned()),
            });
        }

        Ok(reply)
    }

    /// Finds the messages, and the ones they reply to by their ID.
    async fn find_messages(
        &self,
        settings: &GuildSettings,
        search: &Search,
        readable: &mut Readable<'_>,
    ) -> Result<(Vec<Message>, HashMap<MessageId, Message>), Failure> {
        let guild_id = settings.id;
        let count = usize::try_from(search.count).unwrap_or_default();
        let mut messages: Vec<Message> = Vec::new();
        let mut before_id = search.before_id;
        let mut scanned = 0;
        while messages.len() < count && scanned < MAX_SCANNED {
            let page = AuthorSearch {
                author_ids: &search.user_ids,
                channel_ids: &search.channel_ids,
                before_id: Some(before_id),
                after_id: search.after_id,
                limit: PAGE_SIZE,
            };

            let page = self.messages.search_by_author(guild_id, &page).await?;
            let length = page.len();
            let oldest = page.last().map(|message| message.id);

            for message in page {
                if messages.len() == count {
                    break;
                }
                if readable.has(message.channel_id).await {
                    messages.push(message);
                }
            }

            scanned += length;

            match oldest {
                Some(oldest) if length == PAGE_SIZE as usize => before_id = oldest,
                _ => break,
            }
        }

        let ids: Vec<_> = messages
            .iter()
            .filter_map(|message| message.reference_id)
            .collect();
        let mut replied = HashMap::new();
        for message in self.messages.get_many(guild_id, &ids).await? {
            if readable.has(message.channel_id).await {
                replied.insert(message.id, message);
            }
        }

        Ok((messages, replied))
    }
}

// Writes messages as text.

/// The most authors Discord is asked about, and for how long.
const MAX_FETCHED: usize = 25;
const FETCH_TIMEOUT: Duration = Duration::from_secs(5);

type Names = HashMap<UserId, String>;

/// Describes what a message says and comes with.
pub fn content(message: &Message) -> String {
    let text = message.content.iter().filter(|text| !text.is_empty());
    let mut parts: Vec<_> = text.cloned().collect();
    let urls = message.attachment_urls.iter();
    parts.extend(urls.map(|url| format!("[Attachment: {url}]")));

    match message.embeds.len() {
        0 => {}
        1 => parts.push("[1 embed]".to_owned()),
        count => parts.push(format!("[{count} embeds]")),
    }

    if message.sticker_id.is_some() {
        parts.push("[Sticker]".to_owned());
    }

    if parts.is_empty() {
        return "(no content)".to_owned();
    }

    parts.join(" ")
}

fn line(message: &Message, names: &Names, indent: &str) -> String {
    let date = message.created_at.strftime("%d/%m/%y, %H:%M:%S");
    let deleted = if message.is_deleted { " [deleted]" } else { "" };
    let author = names
        .get(&message.author_id)
        .cloned()
        .unwrap_or_else(|| message.author_id.to_string());
    let content = content(message)
        .replace("\r\n", "\n")
        .replace('\n', &format!("\n{indent}    "));

    format!("[{date}]{deleted} @{author} - {content}")
}

fn entry(message: &Message, replied: &HashMap<MessageId, Message>, names: &Names) -> String {
    let Some(id) = message.reference_id else {
        return line(message, names, "");
    };

    let original = replied.get(&id).map_or_else(
        || "(original message not stored)".to_owned(),
        |message| line(message, names, ""),
    );
    let reply = line(message, names, "     ");

    format!("REFERENCE: {original}\n └──{reply}")
}

impl App {
    /// Writes messages by channel, those with the newest message first.
    async fn search_file(
        &self,
        guild_id: GuildId,
        messages: &[Message],
        replied: &HashMap<MessageId, Message>,
    ) -> String {
        let names = self.author_names(messages, replied).await;
        let mut channels: Vec<(_, Vec<_>)> = Vec::new();
        for message in messages {
            let id = message.channel_id;
            match channels.iter_mut().find(|(known, _)| *known == id) {
                Some((_, messages)) => messages.push(message),
                None => channels.push((id, vec![message])),
            }
        }

        let sections = channels.into_iter().map(|(id, messages)| {
            let channel = self.cache.channel(guild_id, id);
            let channel = channel.filter(|channel| !channel.is_hidden());
            let name = channel.and_then(|channel| channel.name.as_deref().map(str::to_owned));
            let name = name.filter(|name| !name.is_empty());
            let name = name.map_or("Unknown channel".to_owned(), |name| format!("#{name}"));

            let count = messages.len();
            let unit = if count == 1 { "message" } else { "messages" };
            let heading = format!("{name} ({id}) - {count} {unit}");
            let line = "=".repeat(repaint_text::length(&heading));
            let entries: Vec<_> = messages
                .iter()
                .map(|message| entry(message, replied, &names))
                .collect();

            format!("{heading}\n{line}\n\n{}", entries.join("\n\n"))
        });

        let sections: Vec<_> = sections.collect();

        format!("{}\n", sections.join("\n\n\n"))
    }

    async fn author_names(
        &self,
        messages: &[Message],
        replied: &HashMap<MessageId, Message>,
    ) -> Names {
        let authors: BTreeSet<_> = messages
            .iter()
            .chain(replied.values())
            .map(|message| message.author_id)
            .collect();
        let until = Instant::now() + FETCH_TIMEOUT;
        let mut names = Names::new();
        let mut fetched = 0;
        for id in authors {
            let mut user = self.cache.user(id);
            if user.is_none() && fetched < MAX_FETCHED {
                fetched += 1;
                let found = timeout_at(until, self.discord.user(id)).await;
                user = found.ok().and_then(Result::ok).flatten();
            }

            if let Some(user) = user {
                names.insert(id, user.username.to_string());
            }
        }

        names
    }
}

#[cfg(test)]
mod tests {
    use jiff::Timestamp;

    use super::*;

    #[test]
    fn writes_replies_below_what_they_answer() {
        let message = |id: u64, content: &str, reference: Option<u64>| Message {
            id: MessageId::new(id),
            guild_id: GuildId::new(1),
            author_id: UserId::new(7),
            is_by_bot: false,
            channel_id: crate::lib::utils::ChannelId::new(3),
            sticker_id: None,
            created_at: Timestamp::UNIX_EPOCH,
            reference_id: reference.map(MessageId::new),
            attachment_urls: Vec::new(),
            embeds: Vec::new(),
            components: Vec::new(),
            content: Some(content.to_owned()),
            is_deleted: id == 1,
        };

        let names = Names::from([(UserId::new(7), "ada".to_owned())]);
        let original = message(1, "Red\nor blue?", None);
        let replied = HashMap::from([(original.id, original)]);
        assert_eq!(
            entry(&message(2, "Blue\r\nof course", Some(1)), &replied, &names),
            "REFERENCE: [01/01/70, 00:00:00] [deleted] @ada - Red\n    or blue?\n \
             └──[01/01/70, 00:00:00] @ada - Blue\n         of course"
        );
        let lost = entry(&message(2, "", Some(5)), &replied, &names);
        assert!(lost.starts_with("REFERENCE: (original message not stored)\n"));
        assert!(lost.ends_with("(no content)"));
    }
}
