//! What Repaint remembers about its servers, so most questions don't need asking Discord: their
//! channels, threads and roles, and the members and users seen lately. Discord's events keep it
//! current. It only holds what Repaint reads.

pub mod update;

use std::{
    cmp::Reverse,
    collections::HashMap,
    sync::{
        Arc, PoisonError, RwLock, RwLockReadGuard, RwLockWriteGuard,
        atomic::{AtomicU64, Ordering},
    },
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use serde::{Deserialize, Deserializer, Serialize};
use twilight_model::{
    channel::{ChannelType, permission_overwrite::PermissionOverwriteType},
    guild::Permissions,
    id::{
        Id,
        marker::{ApplicationMarker, EmojiMarker, GenericMarker, TagMarker},
    },
    util::Timestamp,
};

use crate::lib::utils::{ChannelId, GuildId, RoleId, UserId};
use update::is_on_shard;
pub use update::{Change, Changed};

/// How long a member or user stays after they were last seen or asked for.
const KEEP_FOR: Duration = Duration::from_secs(5 * 60);

/// The most members and the most users that are kept.
pub const MAX_PEOPLE: usize = 100_000;

/// What Repaint remembers, for every shard.
pub struct Cache {
    state: RwLock<State>,
    started: Instant,
}

#[derive(Default)]
struct State {
    me: Option<Me>,
    guilds: HashMap<GuildId, GuildState>,
    users: HashMap<UserId, Kept<User>>,
}

/// The bot's own account.
#[derive(Clone, Debug, PartialEq, Eq, serde::Deserialize, serde::Serialize)]
pub struct Me {
    pub user: Arc<User>,
    pub application_id: Id<ApplicationMarker>,
}

/// A server and what belongs to it.
struct GuildState {
    guild: Arc<Guild>,
    channels: HashMap<ChannelId, Arc<Channel>>,
    roles: HashMap<RoleId, Arc<Role>>,
    members: HashMap<UserId, Kept<Member>>,
}

/// Something that's forgotten once nobody asked for it in a while.
struct Kept<Value> {
    value: Arc<Value>,
    /// In milliseconds since the cache started.
    used_at: AtomicU64,
}

impl<Value> Kept<Value> {
    fn new(value: Arc<Value>, now: u64) -> Self {
        Self {
            value,
            used_at: AtomicU64::new(now),
        }
    }

    fn get(&self, now: u64) -> Arc<Value> {
        self.used_at.store(now, Ordering::Relaxed);
        Arc::clone(&self.value)
    }

    fn used_at(&self) -> u64 {
        self.used_at.load(Ordering::Relaxed)
    }
}

/// How much is remembered.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Counts {
    pub guilds: usize,
    pub channels: usize,
    pub roles: usize,
    pub members: usize,
    pub users: usize,
}

impl Cache {
    pub fn new() -> Self {
        Self {
            state: RwLock::default(),
            started: Instant::now(),
        }
    }

    /// Gets the bot's own account, which is known once a shard is ready.
    pub fn me(&self) -> Option<Me> {
        self.read().me.clone()
    }

    pub fn guild(&self, id: GuildId) -> Option<Arc<Guild>> {
        self.read()
            .guilds
            .get(&id)
            .map(|state| Arc::clone(&state.guild))
    }

    pub fn guild_ids(&self) -> Vec<GuildId> {
        self.read().guilds.keys().copied().collect()
    }

    /// Gets a channel or thread.
    pub fn channel(&self, guild_id: GuildId, id: ChannelId) -> Option<Arc<Channel>> {
        self.read()
            .guilds
            .get(&guild_id)?
            .channels
            .get(&id)
            .cloned()
    }

    /// Gets a server's channels and the threads that are known, in no particular order.
    pub fn channels(&self, guild_id: GuildId) -> Vec<Arc<Channel>> {
        self.read()
            .guilds
            .get(&guild_id)
            .map(|state| state.channels.values().cloned().collect())
            .unwrap_or_default()
    }

    pub fn role(&self, guild_id: GuildId, id: RoleId) -> Option<Arc<Role>> {
        self.read().guilds.get(&guild_id)?.roles.get(&id).cloned()
    }

    /// Gets a server's roles, in no particular order.
    pub fn roles(&self, guild_id: GuildId) -> Vec<Arc<Role>> {
        self.read()
            .guilds
            .get(&guild_id)
            .map(|state| state.roles.values().cloned().collect())
            .unwrap_or_default()
    }

    /// Gets a member's highest role, which is the server's own when they have no other.
    pub fn highest_role(&self, guild_id: GuildId, member: &Member) -> Option<Arc<Role>> {
        let state = self.read();
        let roles = &state.guilds.get(&guild_id)?.roles;
        let ids = member.roles.iter().copied().chain([guild_id.cast()]);
        ids.filter_map(|id| roles.get(&id))
            .max_by_key(|role| (role.position, Reverse(role.id)))
            .cloned()
    }

    /// Gets a member who was seen lately. None doesn't mean they aren't in the server.
    pub fn member(&self, guild_id: GuildId, id: UserId) -> Option<Arc<Member>> {
        let now = self.now();
        let state = self.read();
        let member = state.guilds.get(&guild_id)?.members.get(&id)?;

        Some(member.get(now))
    }

    /// Gets a user who was seen lately.
    pub fn user(&self, id: UserId) -> Option<Arc<User>> {
        let now = self.now();
        self.read().users.get(&id).map(|user| user.get(now))
    }

    pub fn counts(&self) -> Counts {
        let state = self.read();
        let mut counts = Counts {
            guilds: state.guilds.len(),
            users: state.users.len(),
            ..Counts::default()
        };

        for guild in state.guilds.values() {
            counts.channels += guild.channels.len();
            counts.roles += guild.roles.len();
            counts.members += guild.members.len();
        }

        counts
    }

    /// Forgets members and users nobody asked for lately, and the ones unused longest when there
    /// are too many.
    pub fn forget_unused(&self) {
        self.forget_unused_since(self.now().checked_sub(KEEP_FOR.as_millis() as u64));
    }

    /// Forgets members and users last used at a time or before it.
    pub fn forget_unused_since(&self, expired: Option<u64>) {
        let mut state = self.write();
        let State { me, guilds, users } = &mut *state;

        // The bot's own member stays, since its permissions are checked all the time.
        let my_id = me.as_ref().map(|me| me.user.id);

        let used = guilds
            .values()
            .flat_map(|guild| guild.members.values().map(Kept::used_at));
        let cutoff = oldest_to_keep(used.collect()).max(expired);
        for guild in guilds.values_mut() {
            guild
                .members
                .retain(|id, member| Some(member.used_at()) > cutoff || Some(*id) == my_id);
            shrink(&mut guild.members);
        }

        let cutoff = oldest_to_keep(users.values().map(Kept::used_at).collect()).max(expired);

        // Members hold on to their user anyway.
        users.retain(|_, user| Some(user.used_at()) > cutoff || Arc::strong_count(&user.value) > 1);
        shrink(users);
    }

    /// Gets the milliseconds since the cache started.
    pub fn now(&self) -> u64 {
        self.started.elapsed().as_millis() as u64
    }

    // Nothing panics halfway through a change, so what a poisoned lock holds is still right.
    fn read(&self) -> RwLockReadGuard<'_, State> {
        self.state.read().unwrap_or_else(PoisonError::into_inner)
    }

    fn write(&self) -> RwLockWriteGuard<'_, State> {
        self.state.write().unwrap_or_else(PoisonError::into_inner)
    }
}

/// Finds the time at or before which people are forgotten so at most [`MAX_PEOPLE`] stay, or none
/// when there aren't that many.
pub fn oldest_to_keep(mut used: Vec<u64>) -> Option<u64> {
    let excess = used.len().checked_sub(MAX_PEOPLE + 1)?;
    Some(*used.select_nth_unstable(excess).1)
}

/// Gives back memory after a busy time, such as a raid.
fn shrink<Key: Eq + std::hash::Hash, Value>(map: &mut HashMap<Key, Value>) {
    if map.capacity() > 64 && map.len() < map.capacity() / 4 {
        map.shrink_to_fit();
    }
}

// What Repaint remembers about a server itself, and its roles.

/// A server.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize)]
pub struct Guild {
    pub id: GuildId,
    pub name: Box<str>,
    pub description: Option<Box<str>>,
    pub icon: Option<Box<str>>,
    pub banner: Option<Box<str>>,
    pub owner_id: UserId,
    pub rules_channel_id: Option<ChannelId>,
    pub system_channel_id: Option<ChannelId>,
    /// The language its members mostly use, such as `en-US`.
    #[serde(default, deserialize_with = "or_default")]
    pub preferred_locale: Box<str>,
    /// How many boosts the server has.
    pub premium_subscription_count: Option<u32>,
    /// How far members boosted the server, which decides how large its files may be.
    #[serde(default, deserialize_with = "or_default")]
    pub premium_tier: u8,
    #[serde(default, deserialize_with = "or_default")]
    pub emojis: Box<[Emoji]>,
    /// Whether Discord has an outage that affects the server.
    #[serde(default, deserialize_with = "or_default")]
    pub unavailable: bool,
}

/// A server's own emoji.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize)]
pub struct Emoji {
    pub id: Id<EmojiMarker>,
    pub name: Option<Box<str>>,
    #[serde(default, deserialize_with = "or_default")]
    pub animated: bool,
}

/// A role.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize)]
pub struct Role {
    pub id: RoleId,
    pub name: Box<str>,
    pub position: i64,
    #[serde(deserialize_with = "all_bits")]
    pub permissions: Permissions,
    #[serde(default, deserialize_with = "or_default")]
    pub colors: RoleColors,
    #[serde(default, deserialize_with = "or_default")]
    pub hoist: bool,
    #[serde(default, deserialize_with = "or_default")]
    pub managed: bool,
    #[serde(default, deserialize_with = "or_default")]
    pub mentionable: bool,
    pub icon: Option<Box<str>>,
    pub unicode_emoji: Option<Box<str>>,
}

/// A role's colors. The last two make a gradient.
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Eq, Serialize)]
pub struct RoleColors {
    #[serde(rename = "primary_color")]
    pub primary: u32,
    #[serde(rename = "secondary_color")]
    pub secondary: Option<u32>,
    #[serde(rename = "tertiary_color")]
    pub tertiary: Option<u32>,
}

// What Repaint remembers about a channel or thread: what its commands, its log and the dashboard
// read.

/// Set on a channel that the bot can't view. Its name and settings are then made up by Discord.
const OBFUSCATED_FLAG: u64 = 1 << 17;

/// A channel or thread. A field its type doesn't have is none.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize)]
pub struct Channel {
    pub id: ChannelId,
    #[serde(rename = "type")]
    pub kind: ChannelType,
    #[serde(default, deserialize_with = "or_default")]
    pub flags: u64,
    pub name: Option<Box<str>>,
    /// Its category, or a thread's channel.
    pub parent_id: Option<ChannelId>,
    pub position: Option<i64>,
    #[serde(default, deserialize_with = "or_default")]
    pub permission_overwrites: Box<[Overwrite]>,
    #[serde(default, deserialize_with = "or_default")]
    pub nsfw: bool,
    pub topic: Option<Box<str>>,
    pub rate_limit_per_user: Option<u32>,
    pub bitrate: Option<u32>,
    pub user_limit: Option<u32>,
    #[serde(default, deserialize_with = "or_default")]
    pub available_tags: Box<[ForumTag]>,
    pub default_reaction_emoji: Option<Box<DefaultReaction>>,
    /// Who started a thread.
    pub owner_id: Option<UserId>,
    pub thread_metadata: Option<Box<ThreadMetadata>>,
}

impl Channel {
    pub fn is_thread(&self) -> bool {
        matches!(
            self.kind,
            ChannelType::AnnouncementThread
                | ChannelType::PublicThread
                | ChannelType::PrivateThread
        )
    }

    /// Whether messages can be sent in it.
    pub fn has_messages(&self) -> bool {
        self.is_thread()
            || matches!(
                self.kind,
                ChannelType::GuildText
                    | ChannelType::GuildAnnouncement
                    | ChannelType::GuildVoice
                    | ChannelType::GuildStageVoice
            )
    }

    /// Checks whether the bot can't view it, so its name and settings aren't the real ones.
    pub fn is_hidden(&self) -> bool {
        self.flags & OBFUSCATED_FLAG != 0
    }
}

/// What a role or member may do in one channel, unlike in the rest of the server.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize)]
pub struct Overwrite {
    pub id: Id<GenericMarker>,
    #[serde(rename = "type")]
    pub kind: PermissionOverwriteType,
    #[serde(deserialize_with = "all_bits")]
    pub allow: Permissions,
    #[serde(deserialize_with = "all_bits")]
    pub deny: Permissions,
}

/// A tag for a forum's posts.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize)]
pub struct ForumTag {
    pub id: Id<TagMarker>,
    pub name: Box<str>,
    #[serde(default, deserialize_with = "or_default")]
    pub moderated: bool,
    pub emoji_id: Option<Id<EmojiMarker>>,
    pub emoji_name: Option<Box<str>>,
}

/// The reaction a forum suggests on its posts.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize)]
pub struct DefaultReaction {
    pub emoji_id: Option<Id<EmojiMarker>>,
    pub emoji_name: Option<Box<str>>,
}

/// Whether a thread is archived or locked, and when that happens. Times stay as Discord wrote
/// them, since the log shows them.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize)]
pub struct ThreadMetadata {
    pub archived: bool,
    pub archive_timestamp: Box<str>,
    pub auto_archive_duration: u32,
    #[serde(default, deserialize_with = "or_default")]
    pub locked: bool,
    pub invitable: Option<bool>,
    pub create_timestamp: Option<Box<str>>,
}

// What Repaint remembers about people: their account, and who they are in one server.

/// A Discord account.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize)]
pub struct User {
    pub id: UserId,
    pub username: Box<str>,
    pub global_name: Option<Box<str>>,
    /// Only bots still have one. Everyone else has 0.
    #[serde(default, with = "discriminator")]
    pub discriminator: u16,
    pub avatar: Option<Box<str>>,
    /// Discord leaves this out of most events, so none doesn't mean there's no banner.
    pub banner: Option<Box<str>>,
    pub avatar_decoration_data: Option<Box<AvatarDecoration>>,
    pub primary_guild: Option<Box<PrimaryGuild>>,
    #[serde(default, deserialize_with = "or_default")]
    pub bot: bool,
}

impl User {
    /// Gets the name that servers show for people without a nickname.
    pub fn display_name(&self) -> &str {
        self.global_name.as_deref().unwrap_or(&self.username)
    }

    /// Gets the discriminator the way Discord writes it.
    pub fn discriminator(&self) -> String {
        match self.discriminator {
            0 => "0".to_owned(),
            number => format!("{number:04}"),
        }
    }

    /// Gets the username, with the discriminator if there is one.
    pub fn tag(&self) -> String {
        match self.discriminator {
            0 => self.username.to_string(),
            _ => format!("{}#{}", self.username, self.discriminator()),
        }
    }
}

/// Discord sends discriminators as text.
mod discriminator {
    use serde::{Deserialize, Deserializer, Serializer};

    pub fn serialize<S: Serializer>(number: &u16, output: S) -> Result<S::Ok, S::Error> {
        output.collect_str(number)
    }

    pub fn deserialize<'de, D: Deserializer<'de>>(input: D) -> Result<u16, D::Error> {
        let text = Option::<Box<str>>::deserialize(input)?;
        Ok(text.and_then(|text| text.parse().ok()).unwrap_or_default())
    }
}

/// The picture around an avatar.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize)]
pub struct AvatarDecoration {
    pub asset: Box<str>,
}

/// The server whose tag a user wears next to their name.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize)]
pub struct PrimaryGuild {
    pub identity_guild_id: Option<GuildId>,
    pub identity_enabled: Option<bool>,
    pub tag: Option<Box<str>>,
    pub badge: Option<Box<str>>,
}

/// A member of a server.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize)]
pub struct Member {
    pub user: Arc<User>,
    pub nick: Option<Box<str>>,
    pub avatar: Option<Box<str>>,
    pub banner: Option<Box<str>>,
    pub avatar_decoration_data: Option<Box<AvatarDecoration>>,
    pub roles: Box<[RoleId]>,
    pub joined_at: Option<Timestamp>,
    /// Since when they boost the server.
    pub premium_since: Option<Timestamp>,
    pub communication_disabled_until: Option<Timestamp>,
}

impl Member {
    pub fn id(&self) -> UserId {
        self.user.id
    }

    pub fn display_name(&self) -> &str {
        self.nick
            .as_deref()
            .unwrap_or_else(|| self.user.display_name())
    }
}

/// What an event says about a member. What it leaves out, which isn't the same as null, didn't
/// change.
#[derive(Debug, Default, Deserialize)]
pub struct MemberPatch {
    /// Left out where the event has the account elsewhere, as messages do.
    pub user: Option<User>,
    #[serde(default, deserialize_with = "present")]
    nick: Option<Option<Box<str>>>,
    #[serde(default, deserialize_with = "present")]
    avatar: Option<Option<Box<str>>>,
    #[serde(default, deserialize_with = "present")]
    banner: Option<Option<Box<str>>>,
    #[serde(default, deserialize_with = "present")]
    avatar_decoration_data: Option<Option<Box<AvatarDecoration>>>,
    roles: Option<Box<[RoleId]>>,
    #[serde(default, deserialize_with = "present")]
    joined_at: Option<Option<Timestamp>>,
    #[serde(default, deserialize_with = "present")]
    premium_since: Option<Option<Timestamp>>,
    #[serde(default, deserialize_with = "present")]
    communication_disabled_until: Option<Option<Timestamp>>,
}

impl MemberPatch {
    /// Builds the member this describes.
    ///
    /// # Arguments
    ///
    /// * `known` - What was known about the member, for what this leaves out.
    /// * `user` - The member's account.
    pub fn apply(self, known: Option<&Member>, user: Arc<User>) -> Member {
        fn pick<Field: Clone>(
            patch: Option<Option<Field>>,
            known: Option<&Option<Field>>,
        ) -> Option<Field> {
            patch.unwrap_or_else(|| known.cloned().flatten())
        }

        Member {
            user,
            nick: pick(self.nick, known.map(|member| &member.nick)),
            avatar: pick(self.avatar, known.map(|member| &member.avatar)),
            banner: pick(self.banner, known.map(|member| &member.banner)),
            avatar_decoration_data: pick(
                self.avatar_decoration_data,
                known.map(|member| &member.avatar_decoration_data),
            ),
            roles: self
                .roles
                .or_else(|| known.map(|member| member.roles.clone()))
                .unwrap_or_default(),
            joined_at: pick(self.joined_at, known.map(|member| &member.joined_at)),
            premium_since: pick(
                self.premium_since,
                known.map(|member| &member.premium_since),
            ),
            communication_disabled_until: pick(
                self.communication_disabled_until,
                known.map(|member| &member.communication_disabled_until),
            ),
        }
    }
}

// How fields that Discord may leave out, or send in its own way, are read.

/// Reads a field's default when it's null.
pub fn or_default<'de, D, Field>(deserializer: D) -> Result<Field, D::Error>
where
    D: Deserializer<'de>,
    Field: Default + Deserialize<'de>,
{
    Ok(Option::deserialize(deserializer)?.unwrap_or_default())
}

/// Reads a field that's there, which may be null. With a default, one left out is none.
pub fn present<'de, D, Field>(deserializer: D) -> Result<Option<Field>, D::Error>
where
    D: Deserializer<'de>,
    Field: Deserialize<'de>,
{
    Field::deserialize(deserializer).map(Some)
}

/// Reads permissions with every bit Discord sent. Twilight drops the ones it doesn't know, and
/// writing a channel's permissions back would then remove them.
pub fn all_bits<'de, D: Deserializer<'de>>(deserializer: D) -> Result<Permissions, D::Error> {
    let bits: Box<str> = Deserialize::deserialize(deserializer)?;

    bits.parse()
        .map(Permissions::from_bits_retain)
        .map_err(|_| serde::de::Error::custom("invalid permissions"))
}

impl Cache {
    /// Writes a message's text so it stays readable where its mentions wouldn't work, and pings
    /// nobody: with names instead of mentions, and with emoji as plain text.
    pub fn with_names(&self, guild_id: GuildId, text: &str) -> String {
        let mut written = String::with_capacity(text.len());
        let mut rest = text;
        while let Some(start) = rest.find('<') {
            written.push_str(&rest[..start]);
            rest = &rest[start..];
            match self.name_of(guild_id, rest) {
                Some((name, length)) => {
                    written.push_str(&name);
                    rest = &rest[length..];
                }
                None => {
                    written.push('<');
                    rest = &rest[1..];
                }
            }
        }

        written.push_str(rest);

        written
    }

    /// Reads the mention that text starts with, and gets what to write instead and how long it is.
    fn name_of(&self, guild_id: GuildId, text: &str) -> Option<(String, usize)> {
        let inner = text.strip_prefix('<')?;
        let ended = |rest: &str| Some(text.len() - rest.len());

        let (is_animated, emoji) = match inner.strip_prefix('a') {
            Some(inner) => (true, inner),
            None => (false, inner),
        };
        if let Some(emoji) = emoji.strip_prefix(':') {
            let (name, rest) = emoji.split_once(':')?;
            let (id, rest) = read_id(rest)?;
            let is_name = !name.is_empty() && !name.contains(['\n', '\r']);
            let animated = if is_animated { "a" } else { "" };
            let name = is_name.then(|| format!("<{animated}\\:{name}\\:{id}>"))?;
            return Some((name, ended(rest)?));
        }
        if let Some(command) = inner.strip_prefix('/') {
            let (name, rest) = command.split_once(':')?;
            let (_, rest) = read_id(rest)?;
            let is_name = !name.is_empty()
                && name
                    .chars()
                    .all(|letter| letter.is_alphanumeric() || "-_ ".contains(letter));
            return Some((is_name.then(|| format!("/{name}"))?, ended(rest)?));
        }
        if let Some(role) = inner.strip_prefix("@&") {
            let (id, rest) = read_id(role)?;
            let role = self.role(guild_id, id.parse().ok()?);
            return Some((format!("@{}", role?.name), ended(rest)?));
        }
        if let Some(user) = inner.strip_prefix('@') {
            let (id, rest) = read_id(user.strip_prefix('!').unwrap_or(user))?;
            let user_id = id.parse().ok()?;
            let name = match self.member(guild_id, user_id) {
                Some(member) => Some(member.display_name().to_owned()),
                None => self
                    .user(user_id)
                    .map(|user| user.display_name().to_owned()),
            };

            let name = name.map_or_else(|| format!("<@{id}>"), |name| format!("@{name}"));

            return Some((format!("{name} ({id})"), ended(rest)?));
        }

        let (id, rest) = read_id(inner.strip_prefix('#')?)?;
        let channel = self.channel(guild_id, id.parse().ok()?)?;
        let name = channel.name.as_ref().filter(|_| !channel.is_hidden())?;

        Some((format!("#{name}"), ended(rest)?))
    }
}

/// Reads an ID and the `>` after it, and gets the ID and what follows.
fn read_id(text: &str) -> Option<(&str, &str)> {
    let (id, rest) = text.split_once('>')?;
    let is_id = (17..=19).contains(&id.len()) && id.bytes().all(|byte| byte.is_ascii_digit());
    is_id.then_some((id, rest))
}

// What members may do, worked out the way Discord does.

/// Setting a voice channel's status, which Twilight doesn't name yet.
const SET_VOICE_CHANNEL_STATUS: Permissions = Permissions::from_bits_retain(1 << 48);

/// What an owner or administrator may do.
const ALL: Permissions = Permissions::all().union(SET_VOICE_CHANNEL_STATUS);

/// All that a timeout leaves.
const TIMED_OUT: Permissions = Permissions::VIEW_CHANNEL.union(Permissions::READ_MESSAGE_HISTORY);

impl Cache {
    /// Gets what a member may do in the whole server. It's nothing in a server that isn't known.
    pub fn permissions(&self, guild_id: GuildId, member: &Member) -> Permissions {
        self.read()
            .guilds
            .get(&guild_id)
            .map_or(Permissions::empty(), |guild| guild.permissions(member))
    }

    /// Gets what a member may do in a channel, or none when the channel, or a thread's channel,
    /// isn't known.
    pub fn channel_permissions(
        &self,
        guild_id: GuildId,
        channel_id: ChannelId,
        member: &Member,
    ) -> Option<Permissions> {
        let state = self.read();
        let guild = state.guilds.get(&guild_id)?;
        let channel = guild.channels.get(&channel_id)?;

        // Threads have the permissions of the channel they're in.
        let channel = if channel.is_thread() {
            guild.channels.get(&channel.parent_id?)?
        } else {
            channel
        };

        Some(guild.channel_permissions(channel, member))
    }
}

impl Cache {
    /// Gets what a member may do in a channel that isn't a thread, going by the settings given
    /// here and not by those that are known.
    pub fn permissions_in(
        &self,
        guild_id: GuildId,
        channel: &Channel,
        member: &Member,
    ) -> Permissions {
        let state = self.read();
        let guild = state.guilds.get(&guild_id);
        guild.map_or(Permissions::empty(), |guild| {
            guild.channel_permissions(channel, member)
        })
    }
}

impl Cache {
    /// Whether everyone can see a channel that isn't a thread.
    pub fn is_public(&self, guild_id: GuildId, channel: &Channel) -> bool {
        let Some(everyone) = self.role(guild_id, guild_id.cast()) else {
            return false;
        };

        let mut permissions = everyone.permissions;
        if permissions.contains(Permissions::ADMINISTRATOR) {
            return true;
        }

        let mut overwrites = channel.permission_overwrites.iter();
        if let Some(own) = overwrites.find(|overwrite| overwrite.id == guild_id.cast()) {
            permissions = (permissions - own.deny) | own.allow;
        }

        permissions.contains(Permissions::VIEW_CHANNEL)
    }
}

impl GuildState {
    fn permissions(&self, member: &Member) -> Permissions {
        let permissions = self.role_permissions(member);

        if permissions == ALL {
            permissions
        } else {
            limit(permissions, member)
        }
    }

    /// Gets what a member's roles let them do, before a timeout.
    fn role_permissions(&self, member: &Member) -> Permissions {
        if member.id() == self.guild.owner_id {
            return ALL;
        }

        // The role everyone has shares the server's ID.
        let permissions = member
            .roles
            .iter()
            .chain([&self.guild.id.cast()])
            .filter_map(|id| self.roles.get(id))
            .fold(Permissions::empty(), |all, role| all | role.permissions);

        if permissions.contains(Permissions::ADMINISTRATOR) {
            ALL
        } else {
            permissions
        }
    }

    fn channel_permissions(&self, channel: &Channel, member: &Member) -> Permissions {
        let mut permissions = self.role_permissions(member);
        if permissions == ALL {
            return permissions;
        }

        let overwrites = &channel.permission_overwrites;
        if let Some(everyone) = overwrites
            .iter()
            .find(|overwrite| overwrite.id == self.guild.id.cast())
        {
            permissions = (permissions - everyone.deny) | everyone.allow;
        }

        let mut allow = Permissions::empty();
        let mut deny = Permissions::empty();
        for overwrite in overwrites {
            if overwrite.kind == PermissionOverwriteType::Role
                && member.roles.contains(&overwrite.id.cast())
            {
                allow |= overwrite.allow;
                deny |= overwrite.deny;
            }
        }

        permissions = (permissions - deny) | allow;

        if let Some(own) = overwrites.iter().find(|overwrite| {
            overwrite.kind == PermissionOverwriteType::Member && overwrite.id == member.id().cast()
        }) {
            permissions = (permissions - own.deny) | own.allow;
        }

        limit(permissions, member)
    }
}

/// Takes away what a member can't do while timed out.
fn limit(permissions: Permissions, member: &Member) -> Permissions {
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |time| time.as_micros() as i64);
    let is_timed_out = member
        .communication_disabled_until
        .is_some_and(|until| until.as_micros() > now);

    if is_timed_out {
        permissions & TIMED_OUT
    } else {
        permissions
    }
}

// Saving what's remembered about a shard's servers, so a restart can go on from there.

/// What was remembered about one shard's servers.
#[derive(Deserialize, Serialize)]
pub struct SavedShard {
    me: Option<Me>,
    guilds: Vec<SavedGuild>,
}

#[derive(Deserialize, Serialize)]
struct SavedGuild {
    guild: Arc<Guild>,
    channels: Vec<Arc<Channel>>,
    roles: Vec<Arc<Role>>,
    members: Vec<Arc<Member>>,
}

impl Cache {
    /// Gets what's remembered about a shard's servers.
    pub fn capture(&self, shard_id: u32, shard_count: u32) -> SavedShard {
        let state = self.read();
        let guilds = state
            .guilds
            .iter()
            .filter(|(id, _)| is_on_shard(**id, shard_id, shard_count))
            .map(|(_, state)| SavedGuild {
                guild: Arc::clone(&state.guild),
                channels: state.channels.values().cloned().collect(),
                roles: state.roles.values().cloned().collect(),
                members: state
                    .members
                    .values()
                    .map(|member| Arc::clone(&member.value))
                    .collect(),
            })
            .collect();

        SavedShard {
            me: state.me.clone(),
            guilds,
        }
    }

    /// Replaces what's remembered about a shard's servers with what was saved.
    pub fn restore(&self, saved: SavedShard, shard_id: u32, shard_count: u32) {
        self.forget_shard(shard_id, shard_count);

        let now = self.now();
        let mut state = self.write();
        if let Some(me) = saved.me {
            state.me = Some(me);
        }

        for saved in saved.guilds {
            let mut members = std::collections::HashMap::with_capacity(saved.members.len());
            for member in saved.members {
                // Each saved member has its own copy of the user, so share those again.
                let mut member = Arc::unwrap_or_clone(member);
                member.user = state.remember_user(Arc::unwrap_or_clone(member.user), now);
                members.insert(member.id(), Kept::new(Arc::new(member), now));
            }

            state.guilds.insert(
                saved.guild.id,
                GuildState {
                    guild: saved.guild,
                    channels: saved
                        .channels
                        .into_iter()
                        .map(|channel| (channel.id, channel))
                        .collect(),
                    roles: saved
                        .roles
                        .into_iter()
                        .map(|role| (role.id, role))
                        .collect(),
                    members,
                },
            );
        }
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn writes_names_instead_of_mentions() {
        let cache = Cache::new();
        let id = "100000000000000001";
        let guild = json!({
            "id": id, "name": "Paints", "owner_id": "5",
            "roles": [{ "id": id, "name": "Staff", "position": 0, "permissions": "0" }],
            "channels": [{ "id": id, "type": 0, "name": "general" }],
            "members": [{ "user": { "id": id, "username": "ada" }, "nick": "Ada", "roles": [] }],
        });

        cache.apply("GUILD_CREATE", &guild.to_string()).unwrap();
        let text = |text: &str| cache.with_names(id.parse().unwrap(), &text.replace("ID", id));
        assert_eq!(text("a <@ID> <@!ID>"), format!("a @Ada ({id}) @Ada ({id})"));
        assert_eq!(text("<@&ID> in <#ID>!"), "@Staff in #general!");
        assert_eq!(text("</lock now:ID>"), "/lock now");
        assert_eq!(text("<a:hi:ID>"), format!("<a\\:hi\\:{id}>"));

        let unknown = "<@200000000000000002>";
        assert_eq!(text(unknown), format!("{unknown} (200000000000000002)"));

        for same in ["<#200000000000000002>", "1 < 2 <", "<:a>", "<@12>", "<<b>"] {
            assert_eq!(text(same), same);
        }
    }
}
