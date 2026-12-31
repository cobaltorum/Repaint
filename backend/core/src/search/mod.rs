//! Finds what users wrote, as a transcript and a text file.

mod text_file;

use std::{
    collections::{HashMap, HashSet},
    sync::Arc,
};

use twilight_model::guild::Permissions;

use crate::{
    app::App,
    cache::member::Member,
    discord::File,
    handling::{Failure, Place, Reply},
    ids::{ChannelId, MessageId, UserId},
    messages::{AuthorSearch, Message},
    settings::GuildSettings,
    transcripts::NewTranscript,
    variables::{member_variables, object},
};
pub use text_file::content;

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
        guild_id: crate::ids::GuildId,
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
        let (mut before_id, mut scanned) = (search.before_id, 0);
        while messages.len() < count && scanned < MAX_SCANNED {
            let page = AuthorSearch {
                author_ids: &search.user_ids,
                channel_ids: &search.channel_ids,
                before_id: Some(before_id),
                after_id: search.after_id,
                limit: PAGE_SIZE,
            };
            let page = self.messages.search_by_author(guild_id, &page).await?;
            let (length, oldest) = (page.len(), page.last().map(|message| message.id));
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

        let ids = messages.iter().filter_map(|message| message.reference_id);
        let ids: Vec<_> = ids.collect();
        let mut replied = HashMap::new();
        for message in self.messages.get_many(guild_id, &ids).await? {
            if readable.has(message.channel_id).await {
                replied.insert(message.id, message);
            }
        }
        Ok((messages, replied))
    }
}
