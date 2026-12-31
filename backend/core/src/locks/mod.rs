//! Locks channels, so that some roles can't send messages in them, and unlocks them again.

mod expirations;
mod lockdown;
mod queries;
#[cfg(test)]
mod tests;

use std::{
    collections::{HashMap, HashSet},
    sync::{Arc, Mutex},
};

use jiff::Timestamp;
use repaint_config::lockdown::LockPermission;
use repaint_responses::{Object, Rendered};
use repaint_text::{is_permanent, length, parse_duration, trim};
use serde_json::{Value, json};
use twilight_model::{
    channel::{
        ChannelType,
        permission_overwrite::PermissionOverwriteType::{self, Role},
    },
    guild::Permissions,
};

use crate::{
    app::App,
    busy::Busy,
    cache::{
        channel::{Channel, Overwrite},
        member::Member,
    },
    handling::{Failure, Place, Reply},
    ids::{ChannelId, GuildId, RoleId},
    infractions::until,
    settings::GuildSettings,
    text::shorten,
    variables::{member_variables, object, seconds},
};
use expirations::Failing;
pub use expirations::{end_lockdowns, end_locks};
pub use lockdown::Lockdown;

/// The longest reason a lock can have.
pub const MAX_REASON_LENGTH: usize = 1_024;

/// How long a lock can last, in milliseconds: from a minute to a year.
const DURATIONS: std::ops::RangeInclusive<f64> = 60_000.0..=365.0 * 86_400_000.0;

/// The types of channels that can be locked.
pub const LOCKABLE: [ChannelType; 6] = [
    ChannelType::GuildText,
    ChannelType::GuildAnnouncement,
    ChannelType::GuildVoice,
    ChannelType::GuildStageVoice,
    ChannelType::GuildForum,
    ChannelType::GuildMedia,
];

/// What Repaint needs in a channel to change who may do what.
const NEEDED: Permissions = Permissions::MANAGE_ROLES.union(Permissions::VIEW_CHANNEL);

/// What's going on with locks.
#[derive(Default)]
pub struct Locks {
    /// The servers where a lockdown starts or ends right now.
    lockdowns: Busy<GuildId>,
    /// The channels that couldn't be unlocked on time.
    failing: Mutex<HashMap<ChannelId, Failing>>,
}

/// What a lock changed for a role, which is all that says what to put back.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct StoredLock {
    /// What wasn't denied before.
    pub denied: Permissions,
    /// What was allowed before.
    pub allowed: Permissions,
    /// Whether the role had no settings of its own in the channel.
    pub is_created: bool,
}

/// Who locks or unlocks something, and why.
#[derive(Clone)]
pub struct LockRequest {
    pub executor: Arc<Member>,
    pub reason: Option<String>,
    /// When it ends on its own.
    pub expires_at: Option<Timestamp>,
}

/// What happened to a channel.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Outcome {
    Changed,
    /// It already was as asked.
    Unchanged,
    /// Repaint lacks this permission there.
    MissingPermission(&'static str),
    /// The lock would keep Repaint itself out.
    Lockout,
    Failed,
}

/// How a role's settings in a channel change.
struct Change {
    role_id: RoleId,
    allow: Permissions,
    deny: Permissions,
    /// Whether the role has none afterwards.
    is_removed: bool,
}

/// Every permission a lock involves, as Discord calls it, in Discord's order.
const NAMES: [(Permissions, &str); 17] = [
    (Permissions::ADD_REACTIONS, "Add Reactions"),
    (Permissions::STREAM, "Stream"),
    (Permissions::VIEW_CHANNEL, "View Channel"),
    (Permissions::SEND_MESSAGES, "Send Messages"),
    (Permissions::EMBED_LINKS, "Embed Links"),
    (Permissions::ATTACH_FILES, "Attach Files"),
    (Permissions::USE_EXTERNAL_EMOJIS, "Use External Emojis"),
    (Permissions::CONNECT, "Connect"),
    (Permissions::SPEAK, "Speak"),
    (Permissions::MANAGE_ROLES, "Manage Permissions"),
    (Permissions::USE_SLASH_COMMANDS, "Use Application Commands"),
    (Permissions::CREATE_PUBLIC_THREADS, "Create Public Threads"),
    (
        Permissions::CREATE_PRIVATE_THREADS,
        "Create Private Threads",
    ),
    (Permissions::USE_EXTERNAL_STICKERS, "Use External Stickers"),
    (
        Permissions::SEND_MESSAGES_IN_THREADS,
        "Send Messages In Threads",
    ),
    (Permissions::SEND_VOICE_MESSAGES, "Send Voice Messages"),
    (Permissions::SEND_POLLS, "Send Polls"),
];

fn missing(current: Permissions, needed: Permissions) -> Option<&'static str> {
    let mut names = NAMES.iter();
    let missing = needed.difference(current);
    names
        .find(|(permission, _)| missing.contains(*permission))
        .map(|(_, name)| *name)
}

fn bit(permission: LockPermission) -> Permissions {
    use LockPermission as Lock;
    match permission {
        Lock::SendMessages => Permissions::SEND_MESSAGES,
        Lock::SendMessagesInThreads => Permissions::SEND_MESSAGES_IN_THREADS,
        Lock::CreatePublicThreads => Permissions::CREATE_PUBLIC_THREADS,
        Lock::CreatePrivateThreads => Permissions::CREATE_PRIVATE_THREADS,
        Lock::AddReactions => Permissions::ADD_REACTIONS,
        Lock::AttachFiles => Permissions::ATTACH_FILES,
        Lock::EmbedLinks => Permissions::EMBED_LINKS,
        Lock::UseExternalEmojis => Permissions::USE_EXTERNAL_EMOJIS,
        Lock::UseExternalStickers => Permissions::USE_EXTERNAL_STICKERS,
        Lock::SendVoiceMessages => Permissions::SEND_VOICE_MESSAGES,
        Lock::SendPolls => Permissions::SEND_POLLS,
        Lock::UseApplicationCommands => Permissions::USE_SLASH_COMMANDS,
        Lock::Connect => Permissions::CONNECT,
        Lock::Speak => Permissions::SPEAK,
        Lock::Stream => Permissions::STREAM,
        Lock::ViewChannel => Permissions::VIEW_CHANNEL,
    }
}

/// Reads when a lock ends, where none means never. An error means that it can't be used.
pub fn read_end(duration: Option<&str>) -> Result<Option<Timestamp>, ()> {
    let Some(duration) = duration.filter(|text| !is_permanent(trim(text))) else {
        return Ok(None);
    };
    let duration = parse_duration(duration).filter(|length| DURATIONS.contains(length));
    duration.and_then(until).map(Some).ok_or(())
}

/// The option for the channel that a command locks or unlocks.
pub fn channel_option(description: &str) -> Value {
    json!({
        "name": "channel",
        "description": description,
        "type": 7,
        "channel_types": LOCKABLE.map(u8::from),
    })
}

/// Gets the settings that a role has in a channel.
fn overwrite(channel: &Channel, role_id: RoleId) -> Option<&Overwrite> {
    let mut overwrites = channel.permission_overwrites.iter();
    overwrites.find(|overwrite| overwrite.id == role_id.cast())
}

/// Puts changes into a channel's settings, and leaves the others as they are.
fn overwrites_with(channel: &Channel, changes: &[Change]) -> Vec<Overwrite> {
    let changed: HashSet<_> = changes.iter().map(|change| change.role_id.cast()).collect();
    let others = channel.permission_overwrites.iter();
    let others = others.filter(|overwrite| !changed.contains(&overwrite.id));
    let new = changes.iter().filter(|change| !change.is_removed);
    let new = new.map(|change| Overwrite {
        id: change.role_id.cast(),
        kind: Role,
        allow: change.allow,
        deny: change.deny,
    });
    others.cloned().chain(new).collect()
}

fn audit_reason(action: &str, request: &LockRequest) -> String {
    let executor = &request.executor;
    let (name, id) = (&executor.user.username, executor.id());
    let reason = request.reason.as_deref().unwrap_or("No reason provided.");
    shorten(&format!("{action} by @{name} ({id}) - {reason}"), 512)
}

impl GuildSettings {
    /// Gets who a lock is for and what it takes from them.
    fn lock_rules(&self) -> (Vec<RoleId>, Permissions) {
        let settings = &self.data.lockdown;
        let roles: Vec<RoleId> = settings
            .locked_roles
            .iter()
            .filter_map(|id| id.parse().ok())
            .collect();
        let roles = if roles.is_empty() {
            // The role everyone has shares the server's ID.
            vec![self.id.cast()]
        } else {
            roles
        };
        let denied = settings.denied_permissions.iter().copied().map(bit);
        (roles, denied.collect())
    }
}

impl App {
    /// Checks the reason of a lock, or gets the reply that says why it can't be used.
    pub fn refuse_lock_reason(
        &self,
        settings: &GuildSettings,
        request: &LockRequest,
    ) -> Result<Option<Reply>, Failure> {
        let reason = request.reason.as_deref().unwrap_or_default();
        let key = if length(reason) > MAX_REASON_LENGTH {
            "lock.reason_too_long"
        } else if reason.is_empty() && settings.data.lockdown.enforce_reason {
            "lock.reason_required"
        } else {
            return Ok(None);
        };
        let executor = &request.executor;
        let variables = member_variables("executor", &self.cache, settings.id, executor);
        settings.reply(key, variables).map(Some)
    }

    pub async fn lockable_channel(&self, guild_id: GuildId, id: ChannelId) -> Option<Arc<Channel>> {
        let channel = self.discord.channel(guild_id, id).await.ok().flatten();
        channel.filter(|channel| LOCKABLE.contains(&channel.kind))
    }

    pub fn lock_variables(
        &self,
        settings: &GuildSettings,
        channel_id: ChannelId,
        request: &LockRequest,
    ) -> Object {
        let executor = &request.executor;
        let mut variables = member_variables("executor", &self.cache, settings.id, executor);
        variables.extend(object!({
            "channel_id": channel_id,
            "channel_mention": format!("<#{channel_id}>"),
            "lock_reason": request.reason,
            "lock_expires_timestamp": request.expires_at.map(seconds),
        }));
        variables
    }

    /// Tells a channel's members that it was locked or unlocked.
    pub async fn notify_locked(&self, guild_id: GuildId, channel: &Channel, message: Rendered) {
        let Rendered::Ready { body, .. } = message else {
            return;
        };
        if !channel.has_messages() {
            return;
        }
        let sent = self.discord.create_message(channel.id, &body, &[]);
        if let Err(error) = sent.await {
            let place = Place {
                channel_id: Some(channel.id),
                ..Place::server(guild_id)
            };
            self.report(
                &error.into(),
                "Could not send the lock notification.",
                place,
            );
        }
    }

    /// Sets when a channel is unlocked on its own, or that it isn't.
    pub async fn set_lock_end(
        &self,
        guild_id: GuildId,
        channel_id: ChannelId,
        expires_at: Option<Timestamp>,
    ) -> Result<(), Failure> {
        let mut connection = self.database.get().await?;
        match expires_at {
            Some(at) => queries::set_end(&mut connection, guild_id, channel_id, at).await?,
            None => queries::forget_end(&mut connection, channel_id).await?,
        }
        Ok(())
    }

    /// Forgets the locks of a channel that was deleted.
    pub async fn forget_locks(&self, channel_id: ChannelId) -> Result<(), Failure> {
        let mut connection = self.database.get().await?;
        Ok(queries::forget(&mut connection, channel_id).await?)
    }

    /// Leaves out the roles that were deleted.
    fn existing_roles(&self, guild_id: GuildId, roles: Vec<RoleId>) -> Vec<RoleId> {
        let known: HashSet<_> = self
            .cache
            .roles(guild_id)
            .iter()
            .map(|role| role.id)
            .collect();
        let exists = |id: &RoleId| known.is_empty() || known.contains(id) || *id == guild_id.cast();
        roles.into_iter().filter(exists).collect()
    }

    async fn write_overwrites(
        &self,
        guild_id: GuildId,
        channel: &Channel,
        changes: &[Change],
        reason: &str,
    ) -> Result<(), Failure> {
        let overwrites: Vec<_> = overwrites_with(channel, changes)
            .iter()
            .map(|overwrite| {
                json!({
                    "id": overwrite.id,
                    "type": u8::from(overwrite.kind == PermissionOverwriteType::Member),
                    "allow": overwrite.allow.bits().to_string(),
                    "deny": overwrite.deny.bits().to_string(),
                })
            })
            .collect();
        let changes = json!({ "permission_overwrites": overwrites });
        let edited = self
            .discord
            .edit_channel(guild_id, channel.id, &changes, Some(reason));
        edited.await?;
        Ok(())
    }

    /// Takes permissions from the locked roles in a channel, and remembers what they had.
    pub async fn lock_channel(
        &self,
        settings: &GuildSettings,
        channel: &Channel,
        request: &LockRequest,
    ) -> Result<Outcome, Failure> {
        // This replaces all of the channel's overwrites, and those of a hidden one are made up.
        if channel.is_hidden() {
            return Ok(Outcome::MissingPermission("View Channel"));
        }
        let guild_id = settings.id;
        let (roles, denied) = settings.lock_rules();
        let myself = self.myself(guild_id).await?;
        let current = self.cache.permissions_in(guild_id, channel, &myself);
        let is_administrator = current.contains(Permissions::ADMINISTRATOR);
        if !is_administrator && let Some(name) = missing(current, NEEDED | denied) {
            return Ok(Outcome::MissingPermission(name));
        }

        let mut connection = self.database.get().await?;
        let stored = queries::stored(&mut connection, channel.id).await?;
        drop(connection);
        let (mut changes, mut locks) = (Vec::new(), Vec::new());
        for role_id in self.existing_roles(guild_id, roles) {
            let overwrite = overwrite(channel, role_id);
            let allow = overwrite.map_or(Permissions::empty(), |own| own.allow);
            let deny = overwrite.map_or(Permissions::empty(), |own| own.deny);
            let new = denied.difference(deny);
            if new.is_empty() {
                continue;
            }
            changes.push(Change {
                role_id,
                allow: allow.difference(denied),
                deny: deny | denied,
                is_removed: false,
            });
            let before = stored.get(&role_id).copied();
            let nothing = Permissions::empty();
            let lock = StoredLock {
                denied: new | before.map_or(nothing, |lock| lock.denied),
                allowed: (allow & denied) | before.map_or(nothing, |lock| lock.allowed),
                is_created: before.map_or(overwrite.is_none(), |lock| lock.is_created),
            };
            locks.push((role_id, lock));
        }
        if changes.is_empty() {
            return Ok(Outcome::Unchanged);
        }
        if !is_administrator {
            let locked = Channel {
                permission_overwrites: overwrites_with(channel, &changes).into(),
                ..channel.clone()
            };
            let left = self.cache.permissions_in(guild_id, &locked, &myself);
            if !left.contains(NEEDED | denied) {
                return Ok(Outcome::Lockout);
            }
        }

        let reason = audit_reason("Locked", request);
        let written = self.write_overwrites(guild_id, channel, &changes, &reason);
        if let Err(failure) = written.await {
            let place = Place {
                channel_id: Some(channel.id),
                ..Place::server(guild_id)
            };
            self.report(&failure, "Could not lock the channel.", place);
            return Ok(Outcome::Failed);
        }
        let mut connection = self.database.get().await?;
        queries::store(&mut connection, guild_id, channel.id, locks.into_iter()).await?;
        Ok(Outcome::Changed)
    }

    /// Puts back what a lock took in a channel.
    pub async fn unlock_channel(
        &self,
        settings: &GuildSettings,
        channel: &Channel,
        request: &LockRequest,
    ) -> Result<Outcome, Failure> {
        // Read as real, a hidden channel's made-up overwrites would look unlocked, and what to
        // put back would be forgotten.
        if channel.is_hidden() {
            return Ok(Outcome::MissingPermission("View Channel"));
        }
        let guild_id = settings.id;
        let (roles, denied) = settings.lock_rules();
        let mut connection = self.database.get().await?;
        let stored = queries::stored(&mut connection, channel.id).await?;
        drop(connection);
        let mut roles = self.existing_roles(guild_id, roles);
        let others = stored.keys().filter(|id| !roles.contains(id));
        let others: Vec<_> = others.copied().collect();
        roles.extend(others);

        let (mut changes, mut lifted) = (Vec::new(), Vec::new());
        let mut changed = Permissions::empty();
        for role_id in roles {
            let before = stored.get(&role_id);
            let nothing = Permissions::empty();
            let next = overwrite(channel, role_id).and_then(|own| {
                let deny = own
                    .deny
                    .difference(before.map_or(denied, |lock| lock.denied));
                let allow = own.allow | before.map_or(nothing, |lock| lock.allowed);
                let allow = allow.difference(deny);
                let differs = deny != own.deny || allow != own.allow;
                changed |= (own.deny ^ deny) | (own.allow ^ allow);
                differs.then_some((allow, deny))
            });
            if before.is_some() {
                lifted.push(role_id);
            }
            if let Some((allow, deny)) = next {
                changes.push(Change {
                    role_id,
                    allow,
                    deny,
                    is_removed: before.is_some_and(|lock| lock.is_created)
                        && allow.is_empty()
                        && deny.is_empty(),
                });
            }
        }

        let outcome = if changes.is_empty() {
            Outcome::Unchanged
        } else {
            let myself = self.myself(guild_id).await?;
            let current = self.cache.permissions_in(guild_id, channel, &myself);
            if !current.contains(Permissions::ADMINISTRATOR)
                && let Some(name) = missing(current, NEEDED | changed)
            {
                return Ok(Outcome::MissingPermission(name));
            }
            let reason = audit_reason("Unlocked", request);
            let written = self.write_overwrites(guild_id, channel, &changes, &reason);
            if let Err(failure) = written.await {
                let place = Place {
                    channel_id: Some(channel.id),
                    ..Place::server(guild_id)
                };
                self.report(&failure, "Could not unlock the channel.", place);
                return Ok(Outcome::Failed);
            }
            Outcome::Changed
        };
        // What to put back is only forgotten once it was.
        let mut connection = self.database.get().await?;
        if !lifted.is_empty() {
            queries::forget_roles(&mut connection, channel.id, &lifted).await?;
        }
        queries::forget_end(&mut connection, channel.id).await?;
        Ok(outcome)
    }
}
