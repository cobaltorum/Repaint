//! What Repaint remembers about its servers, so most questions don't need asking Discord: their
//! channels, threads and roles, and the members and users seen lately. Discord's events keep it
//! current. It only holds what Repaint reads.

pub mod channel;
pub mod fields;
pub mod guild;
pub mod member;
mod mentions;
mod permissions;
mod save;
#[cfg(test)]
mod tests;
mod update;

use std::{
    cmp::Reverse,
    collections::HashMap,
    sync::{
        Arc, PoisonError, RwLock, RwLockReadGuard, RwLockWriteGuard,
        atomic::{AtomicU64, Ordering},
    },
    time::{Duration, Instant},
};

use twilight_model::id::{Id, marker::ApplicationMarker};

use crate::ids::{ChannelId, GuildId, RoleId, UserId};
use channel::Channel;
use guild::{Guild, Role};
use member::{Member, User};

pub use save::SavedShard;
pub use update::{Change, Changed};

/// How long a member or user stays after they were last seen or asked for.
const KEEP_FOR: Duration = Duration::from_secs(5 * 60);

/// The most members and the most users that are kept.
const MAX_PEOPLE: usize = 100_000;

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
    fn forget_unused_since(&self, expired: Option<u64>) {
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
    fn now(&self) -> u64 {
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
fn oldest_to_keep(mut used: Vec<u64>) -> Option<u64> {
    let excess = used.len().checked_sub(MAX_PEOPLE + 1)?;
    Some(*used.select_nth_unstable(excess).1)
}

/// Gives back memory after a busy time, such as a raid.
fn shrink<Key: Eq + std::hash::Hash, Value>(map: &mut HashMap<Key, Value>) {
    if map.capacity() > 64 && map.len() < map.capacity() / 4 {
        map.shrink_to_fit();
    }
}
