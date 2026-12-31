//! Changes the cache the way each of Discord's events says to.

use std::{collections::HashMap, sync::Arc};

use serde::Deserialize;
use twilight_model::id::{Id, marker::ApplicationMarker};

use crate::{
    cache::{
        Cache, GuildState, Kept, Me, State,
        channel::Channel,
        fields::or_default,
        guild::{Emoji, Guild, Role},
        member::{Member, MemberPatch, User},
    },
    ids::{ChannelId, GuildId, RoleId, UserId},
};

/// What an event changed. By the time the event is handled the cache may have moved on, so this
/// holds what was known before and after it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Change {
    /// Nothing that events are handled by. Members and users seen in it are still remembered.
    None,
    /// It's new or gone when one side is none.
    Guild(Changed<Guild>),
    /// A channel or thread.
    Channel(Changed<Channel>),
    Role(Changed<Role>),
    /// Without a before, nothing was known about the member.
    Member(Changed<Member>),
}

/// Something before and after an event, each none when it didn't exist or wasn't known.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Changed<Value> {
    pub before: Option<Arc<Value>>,
    pub after: Option<Arc<Value>>,
}

/// What GUILD_CREATE and GUILD_UPDATE say about a server. The lists of the first are left out of
/// the second.
#[derive(Deserialize)]
struct GuildPayload {
    id: GuildId,
    name: Box<str>,
    description: Option<Box<str>>,
    icon: Option<Box<str>>,
    banner: Option<Box<str>>,
    owner_id: UserId,
    rules_channel_id: Option<ChannelId>,
    system_channel_id: Option<ChannelId>,
    #[serde(default, deserialize_with = "or_default")]
    preferred_locale: Box<str>,
    premium_subscription_count: Option<u32>,
    #[serde(default, deserialize_with = "or_default")]
    premium_tier: u8,
    #[serde(default, deserialize_with = "or_default")]
    emojis: Box<[Emoji]>,
    roles: Vec<Role>,
    #[serde(default)]
    channels: Vec<Channel>,
    #[serde(default)]
    threads: Vec<Channel>,
    #[serde(default)]
    members: Vec<MemberPatch>,
}

#[derive(Deserialize)]
struct GuildAvailability {
    id: GuildId,
    #[serde(default, deserialize_with = "or_default")]
    unavailable: bool,
}

/// The server something belongs to.
#[derive(Deserialize)]
struct InGuild {
    guild_id: GuildId,
}

#[derive(Deserialize)]
struct MaybeInGuild {
    /// None in direct messages.
    guild_id: Option<GuildId>,
}

#[derive(Deserialize)]
struct Ready {
    user: User,
    application: Application,
}

#[derive(Deserialize)]
struct Application {
    id: Id<ApplicationMarker>,
}

#[derive(Deserialize)]
struct RolePayload {
    guild_id: GuildId,
    role: Role,
}

#[derive(Deserialize)]
struct RoleDelete {
    guild_id: GuildId,
    role_id: RoleId,
}

#[derive(Deserialize)]
struct ChannelDelete {
    id: ChannelId,
    guild_id: Option<GuildId>,
}

#[derive(Deserialize)]
struct ThreadListSync {
    guild_id: GuildId,
    /// The channels whose threads are listed, or none for all of them.
    channel_ids: Option<Vec<ChannelId>>,
    threads: Vec<Channel>,
}

#[derive(Deserialize)]
struct EmojisUpdate {
    guild_id: GuildId,
    emojis: Box<[Emoji]>,
}

/// An event about one user in a server.
#[derive(Deserialize)]
struct UserInGuild {
    guild_id: GuildId,
    user: User,
}

#[derive(Deserialize)]
struct MembersChunk {
    guild_id: GuildId,
    members: Vec<MemberPatch>,
}

/// The people in a message, reaction, voice state or interaction.
#[derive(Deserialize)]
struct People {
    guild_id: Option<GuildId>,
    author: Option<User>,
    user: Option<User>,
    member: Option<MemberPatch>,
    #[serde(default)]
    mentions: Vec<User>,
}

impl Cache {
    /// Applies an event.
    ///
    /// # Arguments
    ///
    /// * `kind` - The event's name, such as `GUILD_CREATE`.
    /// * `data` - What Discord sent with it.
    ///
    /// # Errors
    ///
    /// Returns an error when the event isn't shaped the way Discord documents. Nothing changed.
    pub fn apply(&self, kind: &str, data: &str) -> Result<Change, serde_json::Error> {
        let now = self.now();

        // Read each event before locking, so nobody waits for that.
        Ok(match kind {
            "READY" => {
                let ready: Ready = serde_json::from_str(data)?;
                let mut state = self.write();
                let user = state.remember_user(ready.user, now);
                state.me = Some(Me {
                    user,
                    application_id: ready.application.id,
                });
                Change::None
            }
            "USER_UPDATE" => {
                let user = serde_json::from_str(data)?;
                let mut state = self.write();
                let user = state.remember_user(user, now);
                if let Some(me) = state.me.as_mut().filter(|me| me.user.id == user.id) {
                    me.user = user;
                }
                Change::None
            }
            "GUILD_CREATE" | "GUILD_DELETE" => {
                let GuildAvailability { id, unavailable } = serde_json::from_str(data)?;

                if unavailable {
                    self.write().mark_unavailable(id)
                } else if kind == "GUILD_DELETE" {
                    let before = self.write().guilds.remove(&id).map(|state| state.guild);
                    Change::Guild(Changed {
                        before,
                        after: None,
                    })
                } else {
                    let guild = serde_json::from_str(data)?;
                    self.write().set_guild(guild, true, now)
                }
            }
            "GUILD_UPDATE" => {
                let guild = serde_json::from_str(data)?;
                self.write().set_guild(guild, false, now)
            }
            "GUILD_EMOJIS_UPDATE" => {
                let EmojisUpdate { guild_id, emojis } = serde_json::from_str(data)?;
                self.write().change_guild(guild_id, |guild| Guild {
                    emojis,
                    ..guild.clone()
                })
            }
            "CHANNEL_CREATE" | "CHANNEL_UPDATE" | "THREAD_CREATE" | "THREAD_UPDATE" => {
                let MaybeInGuild { guild_id } = serde_json::from_str(data)?;
                let Some(guild_id) = guild_id else {
                    return Ok(Change::None);
                };
                let channel: Arc<Channel> = Arc::new(serde_json::from_str(data)?);
                let mut state = self.write();
                let before = state
                    .guilds
                    .get_mut(&guild_id)
                    .and_then(|guild| guild.channels.insert(channel.id, Arc::clone(&channel)));
                Change::Channel(Changed {
                    before,
                    after: Some(channel),
                })
            }
            "CHANNEL_DELETE" | "THREAD_DELETE" => {
                let ChannelDelete { id, guild_id } = serde_json::from_str(data)?;
                let mut state = self.write();
                let before = guild_id
                    .and_then(|guild_id| state.guilds.get_mut(&guild_id))
                    .and_then(|guild| guild.channels.remove(&id));
                Change::Channel(Changed {
                    before,
                    after: None,
                })
            }
            "THREAD_LIST_SYNC" => {
                let sync = serde_json::from_str(data)?;
                self.write().sync_threads(sync);
                Change::None
            }
            "GUILD_ROLE_CREATE" | "GUILD_ROLE_UPDATE" => {
                let RolePayload { guild_id, role } = serde_json::from_str(data)?;
                let role = Arc::new(role);
                let mut state = self.write();
                let before = state
                    .guilds
                    .get_mut(&guild_id)
                    .and_then(|guild| guild.roles.insert(role.id, Arc::clone(&role)));
                Change::Role(Changed {
                    before,
                    after: Some(role),
                })
            }
            "GUILD_ROLE_DELETE" => {
                let RoleDelete { guild_id, role_id } = serde_json::from_str(data)?;
                let mut state = self.write();
                let before = state
                    .guilds
                    .get_mut(&guild_id)
                    .and_then(|guild| guild.roles.remove(&role_id));
                Change::Role(Changed {
                    before,
                    after: None,
                })
            }
            "GUILD_MEMBER_ADD" => {
                let InGuild { guild_id } = serde_json::from_str(data)?;
                let member = serde_json::from_str(data)?;
                let after = self.write().set_member(guild_id, member, None, now);
                Change::Member(Changed {
                    before: None,
                    after,
                })
            }
            "GUILD_MEMBER_UPDATE" => {
                let InGuild { guild_id } = serde_json::from_str(data)?;
                let member = serde_json::from_str(data)?;
                self.write().update_member(guild_id, member, now)
            }
            "GUILD_MEMBER_REMOVE" => {
                let UserInGuild { guild_id, user } = serde_json::from_str(data)?;
                let mut state = self.write();
                let before = state
                    .guilds
                    .get_mut(&guild_id)
                    .and_then(|guild| guild.members.remove(&user.id))
                    .map(|member| member.value);
                Change::Member(Changed {
                    before,
                    after: None,
                })
            }
            "GUILD_MEMBERS_CHUNK" => {
                let MembersChunk { guild_id, members } = serde_json::from_str(data)?;
                let mut state = self.write();
                for member in members {
                    state.set_member(guild_id, member, None, now);
                }
                Change::None
            }
            // Presences aren't kept, and what they say about a user arrives as a member update too.
            "MESSAGE_CREATE"
            | "MESSAGE_UPDATE"
            | "MESSAGE_REACTION_ADD"
            | "VOICE_STATE_UPDATE"
            | "INTERACTION_CREATE"
            | "GUILD_BAN_ADD"
            | "GUILD_BAN_REMOVE" => {
                let people = serde_json::from_str(data)?;
                self.write().meet(people, now);
                Change::None
            }
            _ => Change::None,
        })
    }

    /// Remembers a member Discord was asked for.
    ///
    /// # Returns
    ///
    /// The member, or none when the answer doesn't say who it is.
    pub fn remember_member(&self, guild_id: GuildId, member: MemberPatch) -> Option<Arc<Member>> {
        let now = self.now();
        self.write().set_member(guild_id, member, None, now)
    }

    /// Remembers a user Discord was asked for.
    pub fn remember_user(&self, user: User) -> Arc<User> {
        let now = self.now();
        self.write().remember_user(user, now)
    }

    /// Remembers a channel or thread Discord was asked for.
    pub fn remember_channel(&self, guild_id: GuildId, channel: Channel) -> Arc<Channel> {
        let channel = Arc::new(channel);
        if let Some(guild) = self.write().guilds.get_mut(&guild_id) {
            guild.channels.insert(channel.id, Arc::clone(&channel));
        }
        channel
    }

    /// Forgets the servers of one shard.
    pub fn forget_shard(&self, shard_id: u32, shard_count: u32) {
        self.write()
            .guilds
            .retain(|id, _| !is_on_shard(*id, shard_id, shard_count));
    }
}

/// Checks whether a server's events arrive on a shard.
pub fn is_on_shard(id: GuildId, shard_id: u32, shard_count: u32) -> bool {
    (id.get() >> 22) % u64::from(shard_count) == u64::from(shard_id)
}

impl State {
    fn set_guild(&mut self, payload: GuildPayload, is_whole: bool, now: u64) -> Change {
        let id = payload.id;
        let guild = Arc::new(Guild {
            id,
            name: payload.name,
            description: payload.description,
            icon: payload.icon,
            banner: payload.banner,
            owner_id: payload.owner_id,
            rules_channel_id: payload.rules_channel_id,
            system_channel_id: payload.system_channel_id,
            preferred_locale: payload.preferred_locale,
            premium_subscription_count: payload.premium_subscription_count,
            premium_tier: payload.premium_tier,
            emojis: payload.emojis,
            unavailable: false,
        });
        let roles = payload
            .roles
            .into_iter()
            .map(|role| (role.id, Arc::new(role)))
            .collect();
        let channels: HashMap<_, _> = payload
            .channels
            .into_iter()
            .chain(payload.threads)
            .map(|channel| (channel.id, Arc::new(channel)))
            .collect();

        let before = match self.guilds.get_mut(&id) {
            Some(known) => {
                known.roles = roles;
                if is_whole {
                    known.channels = channels;
                }
                Some(std::mem::replace(&mut known.guild, Arc::clone(&guild)))
            }
            None => {
                self.guilds.insert(
                    id,
                    GuildState {
                        guild: Arc::clone(&guild),
                        channels,
                        roles,
                        members: HashMap::new(),
                    },
                );
                None
            }
        };
        for member in payload.members {
            self.set_member(id, member, None, now);
        }

        Change::Guild(Changed {
            before,
            after: Some(guild),
        })
    }

    fn mark_unavailable(&mut self, id: GuildId) -> Change {
        self.change_guild(id, |guild| Guild {
            unavailable: true,
            ..guild.clone()
        })
    }

    fn change_guild(&mut self, id: GuildId, change: impl FnOnce(&Guild) -> Guild) -> Change {
        let Some(state) = self.guilds.get_mut(&id) else {
            return Change::None;
        };
        let after = Arc::new(change(&state.guild));
        let before = std::mem::replace(&mut state.guild, Arc::clone(&after));

        Change::Guild(Changed {
            before: Some(before),
            after: Some(after),
        })
    }

    fn sync_threads(&mut self, sync: ThreadListSync) {
        let Some(guild) = self.guilds.get_mut(&sync.guild_id) else {
            return;
        };

        // Only active threads are listed, so an archived one that's missing isn't gone.
        guild.channels.retain(|_, channel| {
            let is_active = channel
                .thread_metadata
                .as_ref()
                .is_some_and(|thread| !thread.archived);
            let is_listed = sync.channel_ids.as_ref().is_none_or(|parents| {
                channel
                    .parent_id
                    .is_some_and(|parent| parents.contains(&parent))
            });
            !(channel.is_thread() && is_active && is_listed)
        });
        guild.channels.extend(
            sync.threads
                .into_iter()
                .map(|thread| (thread.id, Arc::new(thread))),
        );
    }

    /// Remembers a member, and the user they are. In a server that isn't known, only the user.
    ///
    /// # Arguments
    ///
    /// * `known` - What was known about the member, for what the event leaves out.
    ///
    /// # Returns
    ///
    /// The member, or none when the event doesn't say who it is.
    fn set_member(
        &mut self,
        guild_id: GuildId,
        mut patch: MemberPatch,
        known: Option<&Member>,
        now: u64,
    ) -> Option<Arc<Member>> {
        let user = self.remember_user(patch.user.take()?, now);
        let id = user.id;
        let member = Arc::new(patch.apply(known, user));

        if let Some(guild) = self.guilds.get_mut(&guild_id) {
            guild
                .members
                .insert(id, Kept::new(Arc::clone(&member), now));
        }
        Some(member)
    }

    fn update_member(&mut self, guild_id: GuildId, mut patch: MemberPatch, now: u64) -> Change {
        let Some(user) = &patch.user else {
            return Change::None;
        };
        let before = self.known_member(guild_id, user.id);

        let after = match &before {
            Some(known) => self.set_member(guild_id, patch, Some(known), now),
            // Members nobody has seen lately aren't worth remembering for a new role.
            None => patch
                .user
                .take()
                .map(|user| self.remember_user(user, now))
                .map(|user| Arc::new(patch.apply(None, user))),
        };

        Change::Member(Changed { before, after })
    }

    fn known_member(&self, guild_id: GuildId, id: UserId) -> Option<Arc<Member>> {
        let member = self.guilds.get(&guild_id)?.members.get(&id)?;
        Some(Arc::clone(&member.value))
    }

    /// Remembers the people in an event.
    fn meet(&mut self, people: People, now: u64) {
        for user in people.mentions {
            self.remember_user(user, now);
        }

        let author = people.author.or(people.user);
        match (people.guild_id, people.member) {
            (Some(guild_id), Some(mut member)) => {
                member.user = member.user.or(author);
                let known = member
                    .user
                    .as_ref()
                    .and_then(|user| self.known_member(guild_id, user.id));
                self.set_member(guild_id, member, known.as_deref(), now);
            }
            _ => {
                if let Some(author) = author {
                    self.remember_user(author, now);
                }
            }
        }
    }

    /// Remembers a user. Members of several servers share one copy.
    pub(super) fn remember_user(&mut self, user: User, now: u64) -> Arc<User> {
        if let Some(known) = self.users.get(&user.id)
            && *known.value == user
        {
            return known.get(now);
        }

        let user = Arc::new(user);
        self.users
            .insert(user.id, Kept::new(Arc::clone(&user), now));
        user
    }
}
