//! Tells members when something they follow comes up.

mod manage;
mod queries;

use std::{
    collections::{HashMap, HashSet},
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};

use futures_util::future::join_all;
use jiff::Timestamp;
use repaint_database::Database;
use repaint_pattern::{MatchOptions, Pattern, PatternSet};
use repaint_responses::Rendered;
use repaint_service::error;
use tokio::{task::spawn_blocking, time::Instant};
use twilight_model::guild::Permissions;

use crate::{
    app::App,
    commands::HIGHLIGHTS,
    handling::{Failure, IncomingMessage, Place},
    ids::{GuildId, UserId},
    images,
    recent::Recent,
    settings::{GuildSettings, Kept, LoadError},
    text::shorten,
    variables::{iso, object, seconds},
};
pub use manage::{Change, MAX_PATTERN_LENGTH};

/// How long what a server's members follow is kept.
const KEPT: Duration = Duration::from_secs(5 * 60);
const MAX_KEPT: usize = 1_000;

/// The most memory all servers' patterns can take before they're loaded again, in bytes.
const MAX_MEMORY: usize = 128 * 1024 * 1024;

/// The most memory and patterns that count for one server. The rest are ignored.
const MAX_GUILD_MEMORY: usize = 8 * 1024 * 1024;
const MAX_GUILD_PATTERNS: usize = 10_000;

/// The most members told about one message.
const MAX_TOLD: usize = 100;

const MATCHING: MatchOptions = MatchOptions {
    case_insensitive: true,
    dot_all: false,
    multi_line: false,
};

/// What a channel does for a member's highlights. The numbers are how they're saved.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Scope {
    Include = 0,
    Exclude = 1,
}

impl Scope {
    pub fn from_number(number: i32) -> Option<Self> {
        match number {
            0 => Some(Self::Include),
            1 => Some(Self::Exclude),
            _ => None,
        }
    }
}

/// What one member set up in a server.
#[derive(Debug, Default)]
struct Own {
    patterns: Vec<String>,
    /// Whose messages don't count.
    blocked: Vec<String>,
    channels: Vec<(String, Scope)>,
}

pub struct Highlights {
    guilds: Arc<Kept<GuildId, Followed>>,
    /// How much memory they take.
    memory: Arc<AtomicUsize>,
    /// Who was told about whose messages.
    told: Recent<(GuildId, UserId, UserId)>,
}

impl Default for Highlights {
    fn default() -> Self {
        Self {
            guilds: Arc::new(Kept::new(MAX_KEPT)),
            memory: Arc::default(),
            told: Recent::new(100_000),
        }
    }
}

/// What a server's members follow.
struct Followed {
    /// None when nobody follows anything.
    set: Option<PatternSet>,
    patterns: Vec<String>,
    followers: Vec<Follower>,
    ends: Instant,
    memory: usize,
    total: Arc<AtomicUsize>,
}

impl Drop for Followed {
    fn drop(&mut self) {
        self.total.fetch_sub(self.memory, Ordering::Relaxed);
    }
}

struct Follower {
    user_id: UserId,
    /// The places of their patterns, in their own order.
    patterns: Vec<usize>,
    blocked: HashSet<String>,
    included: HashSet<String>,
    excluded: HashSet<String>,
}

impl Follower {
    /// Whether a channel counts for them.
    ///
    /// # Arguments
    ///
    /// * `places` - The channel, and what it's in.
    fn follows_in(&self, places: &[String]) -> bool {
        let is_in = |ids: &HashSet<String>| places.iter().any(|id| ids.contains(id));
        !is_in(&self.excluded) && (self.included.is_empty() || is_in(&self.included))
    }
}

impl Followed {
    async fn load(
        guild_id: GuildId,
        database: Database,
        total: Arc<AtomicUsize>,
    ) -> Result<Self, LoadError> {
        let failed =
            |error: diesel::result::Error| LoadError::from(repaint_database::Error::from(error));
        let mut connection = database.get().await?;
        let rows = queries::all(&mut connection, guild_id)
            .await
            .map_err(failed)?;
        let scopes = queries::all_scopes(&mut connection, guild_id).await;
        let scopes = scopes.map_err(failed)?;
        drop(connection);
        // Compiling thousands of patterns takes a while.
        let compiled = spawn_blocking(move || Self::compile(guild_id, rows, scopes, total));
        compiled.await.map_err(|_| LoadError::Crashed)
    }

    fn compile(
        guild_id: GuildId,
        rows: Vec<queries::Row>,
        scopes: Vec<(String, String, i32)>,
        total: Arc<AtomicUsize>,
    ) -> Self {
        let mut patterns = Vec::new();
        // Where each pattern is, or none when it's ignored.
        let mut places: HashMap<String, Option<usize>> = HashMap::new();
        let mut memory = 0;
        let mut find = |pattern: String| {
            if let Some(place) = places.get(&pattern) {
                return *place;
            }
            let needed = Pattern::new(&pattern, MATCHING).map(|pattern| pattern.memory_usage());
            let place = match needed {
                Ok(needed)
                    if patterns.len() < MAX_GUILD_PATTERNS
                        && memory + needed <= MAX_GUILD_MEMORY =>
                {
                    memory += needed;
                    patterns.push(pattern.clone());
                    Some(patterns.len() - 1)
                }
                Ok(_) => None,
                Err(error) => {
                    error!("A highlight in server {guild_id} can't be used: {error}");
                    None
                }
            };
            places.insert(pattern, place);
            place
        };

        let mut followers = Vec::new();
        for (user_id, own, blocked) in rows {
            let mut indexes = Vec::new();
            for index in own.into_iter().flatten().filter_map(&mut find) {
                if !indexes.contains(&index) {
                    indexes.push(index);
                }
            }
            let Some(id) = user_id.parse().ok().filter(|_| !indexes.is_empty()) else {
                continue;
            };
            let in_scope = |wanted: Scope| {
                let own = scopes.iter().filter(|(user, ..)| *user == user_id);
                own.filter(|(.., kind)| Scope::from_number(*kind) == Some(wanted))
                    .map(|(_, channel, _)| channel.clone())
                    .collect()
            };
            followers.push(Follower {
                user_id: id,
                patterns: indexes,
                blocked: blocked.into_iter().flatten().collect(),
                included: in_scope(Scope::Include),
                excluded: in_scope(Scope::Exclude),
            });
        }

        let set = (!patterns.is_empty()).then(|| PatternSet::all(&patterns, MATCHING));
        let set = set.transpose().unwrap_or_else(|error| {
            error!("The highlights in server {guild_id} can't be used: {error}");
            None
        });
        let memory = set.as_ref().map_or(0, PatternSet::memory_usage);
        total.fetch_add(memory, Ordering::Relaxed);
        Self {
            set,
            patterns,
            followers,
            ends: Instant::now() + KEPT,
            memory,
            total,
        }
    }

    /// Finds who follows a text, each with the first of their patterns that matches.
    fn matching(&self, text: &str) -> Vec<(&Follower, &str)> {
        let Some(set) = &self.set else {
            return Vec::new();
        };
        let matching: HashSet<_> = set.matching_patterns(text).into_iter().collect();
        if matching.is_empty() {
            return Vec::new();
        }
        let first = |follower: &Follower| {
            let mut own = follower.patterns.iter();
            own.find(|index| matching.contains(index)).copied()
        };
        self.followers
            .iter()
            .filter_map(|follower| Some((follower, self.patterns[first(follower)?].as_str())))
            .collect()
    }
}

impl App {
    /// Tells everyone who follows something in a message about it.
    pub async fn tell_followers(&self, settings: &GuildSettings, message: &IncomingMessage) {
        if let Err(failure) = self.find_followers(settings, message).await {
            let place = Place {
                channel_id: Some(message.channel_id),
                ..Place::server(message.guild_id)
            };
            self.report(&failure, "Process a highlight notification.", place);
        }
    }

    async fn find_followers(
        &self,
        settings: &GuildSettings,
        message: &IncomingMessage,
    ) -> Result<(), Failure> {
        // A pattern never matches the label that forwarded text is shown with.
        let text = message.full_text();
        if !settings.data.highlights.enabled || text.is_empty() {
            return Ok(());
        }
        let (own, guild_id) = (&self.highlights, message.guild_id);
        if own.memory.load(Ordering::Relaxed) > MAX_MEMORY {
            own.guilds.forget_all();
        }
        let load = || Followed::load(guild_id, self.database.clone(), Arc::clone(&own.memory));
        let is_current = |followed: &Followed| followed.ends > Instant::now();
        let followed = own.guilds.get(guild_id, is_current, load, |_| {}).await?;

        let author_id = message.author.id;
        let author = author_id.to_string();
        let mut places = Vec::new();
        let mut next = Some(message.channel_id);
        // A thread is in a channel, which is in a category.
        while let Some(id) = next.filter(|_| places.len() < 3) {
            places.push(id.to_string());
            let channel = self.cache.channel(guild_id, id);
            next = channel.and_then(|channel| channel.parent_id);
        }
        let told = followed
            .matching(&text)
            .into_iter()
            .filter(|(follower, _)| {
                follower.user_id != author_id
                    && !follower.blocked.contains(&author)
                    && follower.follows_in(&places)
                    && !own.told.has(&(guild_id, follower.user_id, author_id))
            })
            .take(MAX_TOLD)
            .map(|(follower, pattern)| self.tell(settings, message, follower.user_id, pattern));
        join_all(told).await;
        Ok(())
    }

    /// Tells one member, unless they can't see the message or were told a moment ago.
    async fn tell(
        &self,
        settings: &GuildSettings,
        message: &IncomingMessage,
        user_id: UserId,
        pattern: &str,
    ) {
        let (guild_id, channel_id) = (message.guild_id, message.channel_id);
        let member = self.discord.member(guild_id, user_id).await;
        let Some(member) = member.unwrap_or_default() else {
            return;
        };
        let permissions = self
            .cache
            .channel_permissions(guild_id, channel_id, &member);
        if !permissions.is_some_and(|own| own.contains(Permissions::VIEW_CHANNEL)) {
            return;
        }
        // Someone who can't use the command anymore keeps what they set up, but isn't told.
        let may_use = self.may_use(settings, &member, &HIGHLIGHTS).await;
        if !may_use.unwrap_or_default() {
            return;
        }
        let cooldown = settings.data.highlights.notification_cooldown_ms;
        let cooldown = Duration::from_millis(u64::try_from(cooldown).unwrap_or_default());
        let key = (guild_id, user_id, message.author.id);
        if !self.highlights.told.claim(key, cooldown) {
            return;
        }

        let (author, by) = (&message.author, message.member.as_deref());
        let created = Timestamp::from_millisecond(message.sent_at()).unwrap_or_default();
        let urls = message.all_attachments().map(|file| file.url.as_str());
        let urls: Vec<_> = urls.collect();
        let channel = self.cache.channel(guild_id, channel_id);
        let variables = object!({
            "highlight_pattern": pattern,
            "message_id": message.id,
            "message_url": message.url(),
            "message_content": shorten(&message.labelled_text().unwrap_or_default(), 3_800),
            "message_created_at": iso(created),
            "message_created_timestamp": seconds(created),
            "message_attachment_count": urls.len(),
            "message_attachment_urls": urls.join("\n"),
            "channel_id": channel_id,
            "channel_name": channel.as_ref().and_then(|channel| channel.name.as_deref()),
            "channel_mention": format!("<#{channel_id}>"),
            "author_id": author.id,
            "author_username": author.username,
            "author_display_name":
                by.map_or_else(|| author.display_name(), |member| member.display_name()),
            "author_tag": author.tag(),
            "author_mention": format!("<@{}>", author.id),
            "author_avatar_url": match by {
                Some(member) => images::member_avatar(guild_id, member),
                None => images::avatar(author),
            },
            "author_global_avatar_url": images::avatar(author),
            "author_is_bot": author.bot,
        });
        let rendered = async {
            let own = self.settings.user(user_id).await?;
            Ok::<_, Failure>(own.render_notification(guild_id, variables)?)
        };
        match rendered.await {
            Ok(Rendered::Ready { body, .. }) => {
                // Many people don't accept messages.
                let _ = self.discord.message_user(user_id, &body).await;
            }
            Ok(_) => {}
            Err(failure) => {
                let place = Place::member(guild_id, user_id);
                self.report(&failure, "Process a highlight notification.", place);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_who_follows_a_text() {
        let list = |items: &[&str]| Some(items.iter().map(|item| (*item).to_owned()).collect());
        let rows = vec![
            ("1".to_owned(), list(&["blue", "PAINT", "("]), None),
            ("2".to_owned(), list(&["paint", "b.ue"]), list(&["9"])),
            ("3".to_owned(), None, None),
        ];
        let scope = |user: &str, channel: &str, kind| (user.to_owned(), channel.to_owned(), kind);
        let scopes = vec![scope("1", "10", 0), scope("1", "11", 1)];
        let total = Arc::default();
        let guild_id = "7".parse().unwrap();
        let followed = Followed::compile(guild_id, rows, scopes, Arc::clone(&total));
        assert!(total.load(Ordering::Relaxed) > 0);

        let found = |text: &str| -> Vec<_> {
            let found = followed.matching(text).into_iter();
            found
                .map(|(own, pattern)| (own.user_id.get(), pattern.to_owned()))
                .collect()
        };
        assert_eq!(
            found("Blue paint"),
            [(1, "blue".to_owned()), (2, "paint".to_owned())]
        );
        assert!(found("red").is_empty());
        let places = |ids: &[&str]| -> Vec<_> { ids.iter().map(|id| (*id).to_owned()).collect() };
        let [first, second] = &followed.followers[..] else {
            panic!("two people follow something");
        };
        assert!(first.follows_in(&places(&["12", "10"])));
        assert!(!first.follows_in(&places(&["11", "10"])) && !first.follows_in(&places(&["12"])));
        assert!(second.follows_in(&places(&["12"])));
        drop(followed);
        assert_eq!(total.load(Ordering::Relaxed), 0);
    }
}
