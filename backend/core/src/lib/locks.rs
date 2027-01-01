//! Locks channels, so that some roles can't send messages in them, and unlocks them again.

use std::{
    collections::{HashMap, HashSet},
    sync::{Arc, Mutex, PoisonError},
};

use diesel_async::AsyncPgConnection;
use jiff::{Timestamp, ToSpan};
use repaint_config::moderation::LockPermission;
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
    lib::{
        audit_log::{Action, Actor, Event},
        cache::{Channel, Member, Overwrite},
        error_log::{Problem, Report},
        handling::{Failure, Place, Replier, Reply},
        infractions::until,
        settings::GuildSettings,
        utils::{Busy, ChannelId, GuildId, RoleId, shorten},
        variables::{member_variables, object, seconds},
    },
};
use queries::Due;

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
    let others = channel
        .permission_overwrites
        .iter()
        .filter(|overwrite| !changed.contains(&overwrite.id));
    let new = changes
        .iter()
        .filter(|change| !change.is_removed)
        .map(|change| Overwrite {
            id: change.role_id.cast(),
            kind: Role,
            allow: change.allow,
            deny: change.deny,
        });

    others.cloned().chain(new).collect()
}

fn audit_reason(action: &str, request: &LockRequest) -> String {
    let executor = &request.executor;
    let name = &executor.user.username;
    let id = executor.id();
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

        let mut changes = Vec::new();
        let mut locks = Vec::new();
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
        let others: Vec<_> = stored
            .keys()
            .filter(|id| !roles.contains(id))
            .copied()
            .collect();
        roles.extend(others);

        let mut changes = Vec::new();
        let mut lifted = Vec::new();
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

// Locks or unlocks all the channels a server chose for it.

/// The most channels a message lists.
const LISTED: usize = 20;

/// What to do with a server's channels.
#[derive(Clone, Copy, Debug)]
pub struct Lockdown {
    /// Whether they're locked rather than unlocked.
    pub is_start: bool,
    /// Where it was asked for, which is where it's announced.
    pub channel_id: ChannelId,
    /// Whether the channels themselves aren't told.
    pub is_silent: bool,
    pub has_announcement: bool,
}

impl Lockdown {
    /// Picks a message for starting or ending.
    fn pick(&self, start: &'static str, end: &'static str) -> &'static str {
        if self.is_start { start } else { end }
    }
}

/// How changing a lockdown's channels went.
#[derive(Default)]
struct LockdownChanges {
    changed: i32,
    skipped: Vec<ChannelId>,
    failed: Vec<(ChannelId, Problem)>,
}

fn list(channels: &[ChannelId]) -> Option<String> {
    let listed: Vec<_> = channels
        .iter()
        .take(LISTED)
        .map(|id| format!("<#{id}>"))
        .collect();
    let more = channels.len() - listed.len();
    let listed = listed.join(", ");

    match more {
        _ if channels.is_empty() => None,
        0 => Some(listed),
        _ => Some(format!("{listed} and {more} more")),
    }
}

impl App {
    /// Starts or ends a lockdown.
    ///
    /// # Arguments
    ///
    /// * `replier` - Tells whoever asked how it goes. None when it ends on its own.
    pub async fn run_lockdown(
        self: &Arc<Self>,
        settings: &Arc<GuildSettings>,
        lockdown: Lockdown,
        request: LockRequest,
        replier: Option<Replier>,
    ) -> Result<Reply, Failure> {
        let guild_id = settings.id;
        let Lockdown {
            is_start,
            channel_id: starting_id,
            ..
        } = lockdown;
        let starting = self
            .discord
            .channel(guild_id, starting_id)
            .await
            .ok()
            .flatten();

        let known = starting.as_ref().filter(|channel| !channel.is_hidden());
        let place = object!({
            "starting_channel_id": starting_id,
            "starting_channel_name": known.and_then(|channel| channel.name.as_deref()),
            "starting_channel_mention": format!("<#{starting_id}>"),
        });
        let executor = &request.executor;
        let mut variables = member_variables("executor", &self.cache, guild_id, executor);
        variables.extend(place.clone());
        variables.extend(object!({
            "lock_reason": request.reason,
            "lock_expires_timestamp": request.expires_at.map(seconds),
        }));

        let channels = &settings.data.lockdown.lockdown_channels;
        if channels.is_empty() {
            return settings.reply("lockdown.not_configured", variables);
        }
        if let Some(refusal) = self.refuse_lock_reason(settings, &request)? {
            return Ok(refusal);
        }
        let Some(working) = self.locks.lockdowns.start(guild_id) else {
            return settings.reply("lockdown.busy", variables);
        };

        if let Some(replier) = &replier {
            let key = lockdown.pick("lockdown.starting", "lockdown.ending");
            let message = settings.render(key, variables.clone())?;
            replier.send(message).await?;
        }

        let changes = self
            .change_lockdown_channels(settings, lockdown, &request, &place)
            .await?;

        let mut connection = self.database.get().await?;

        // Nobody sees how it went when it ends on its own, so the error log says which channels
        // are still locked. Trying again could unlock one during a later lockdown.
        if !is_start && replier.is_none() {
            self.report_still_locked(&mut connection, guild_id, &changes.failed)
                .await?;
        }

        let expires_at = request.expires_at.filter(|_| is_start);
        match expires_at {
            Some(at) => {
                queries::set_lockdown_end(&mut connection, guild_id, starting_id, at).await?;
            }
            None => queries::forget_lockdown_end(&mut connection, guild_id).await?,
        }
        drop((connection, working));

        if changes.changed > 0 {
            let action = if is_start {
                Action::LockdownStarted
            } else {
                Action::LockdownEnded
            };
            self.audit.record(Event {
                channel_id: Some(starting_id),
                reason: request.reason.clone(),
                count: Some(changes.changed),
                until: expires_at,
                ..Event::new(guild_id, action, self.actor(executor.id()))
            });
        }

        let failed: Vec<_> = changes.failed.into_iter().map(|(id, _)| id).collect();
        variables.extend(object!({
            "lockdown_total": channels.len(),
            "lockdown_changed": changes.changed,
            "lockdown_skipped": list(&changes.skipped),
            "lockdown_failed": list(&failed),
        }));
        let has_messages = starting.is_some_and(|channel| channel.has_messages());
        if changes.changed > 0 && lockdown.has_announcement && has_messages {
            self.announce_lockdown(settings, lockdown, variables.clone())
                .await?;
        }

        if let Some(replier) = replier {
            let key = lockdown.pick("lockdown.started", "lockdown.ended");
            replier.send(settings.render(key, variables)?).await?;
            replier.finish(|| None).await;
        }

        Ok(Reply::none())
    }

    /// Locks or unlocks each channel of a lockdown, and tells those that changed.
    ///
    /// # Arguments
    ///
    /// * `place` - Variables for where it was asked for.
    async fn change_lockdown_channels(
        &self,
        settings: &GuildSettings,
        lockdown: Lockdown,
        request: &LockRequest,
        place: &Object,
    ) -> Result<LockdownChanges, Failure> {
        let guild_id = settings.id;
        let channels = &settings.data.lockdown.lockdown_channels;
        let mut changes = LockdownChanges::default();

        let ids = channels
            .iter()
            .filter_map(|id| id.parse::<ChannelId>().ok());
        for id in ids {
            let Some(channel) = self.lockable_channel(guild_id, id).await else {
                changes.failed.push((id, Problem::MissingAccess));
                continue;
            };

            let outcome = if lockdown.is_start {
                self.lock_channel(settings, &channel, request).await?
            } else {
                self.unlock_channel(settings, &channel, request).await?
            };
            match outcome {
                Outcome::Changed => {
                    changes.changed += 1;
                    if lockdown.is_silent || id == lockdown.channel_id {
                        continue;
                    }

                    let key =
                        lockdown.pick("lockdown.start_notification", "lockdown.end_notification");
                    let mut variables = self.lock_variables(settings, id, request);
                    variables.extend(place.clone());
                    let message = settings.render(key, variables)?;
                    self.notify_locked(guild_id, &channel, message).await;
                }
                Outcome::Unchanged => changes.skipped.push(id),
                Outcome::MissingPermission("View Channel") => {
                    changes.failed.push((id, Problem::MissingAccess));
                }
                _ => changes.failed.push((id, Problem::MissingPermissions)),
            }
        }

        Ok(changes)
    }

    /// Adds the channels that a lockdown's end left locked to the error log.
    async fn report_still_locked(
        &self,
        connection: &mut AsyncPgConnection,
        guild_id: GuildId,
        failed: &[(ChannelId, Problem)],
    ) -> Result<(), Failure> {
        for (id, problem) in failed {
            if queries::stored(connection, *id).await?.is_empty() {
                continue;
            }

            let operation = "Unlock a channel when a timed lockdown ended. Check Repaint's \
                             access and permissions there, then unlock it.";
            self.errors.record(Report {
                channel_id: Some(*id),
                ..Report::new(guild_id, *problem, operation)
            });
        }

        Ok(())
    }

    /// Announces a lockdown where it was asked for.
    async fn announce_lockdown(
        &self,
        settings: &GuildSettings,
        lockdown: Lockdown,
        variables: Object,
    ) -> Result<(), Failure> {
        let key = lockdown.pick("lockdown.start_announcement", "lockdown.end_announcement");
        let Rendered::Ready { body, .. } = settings.render(key, variables)? else {
            return Ok(());
        };

        let sent = self.discord.create_message(lockdown.channel_id, &body, &[]);
        if let Err(error) = sent.await {
            let place = Place {
                channel_id: Some(lockdown.channel_id),
                ..Place::server(settings.id)
            };
            self.report(
                &error.into(),
                "Could not send the lockdown announcement.",
                place,
            );
        }

        Ok(())
    }
}

// Unlocks channels and ends lockdowns on time.

/// The most locks that are ended at once. The rest follow the next time.
const BATCH: i64 = 100;

const RETRY_MINUTES: i64 = 10;

/// How long a channel that can't be unlocked is tried again.
const GIVE_UP_HOURS: i64 = 24;

/// A channel that couldn't be unlocked on time.
#[derive(Clone, Copy)]
pub struct Failing {
    since: Timestamp,
    retry_at: Timestamp,
}

fn guilds(app: &App) -> Vec<String> {
    let ids = app.cache.guild_ids();
    ids.iter().map(ToString::to_string).collect()
}

/// Unlocks every channel whose lock ran out.
pub async fn end_locks(app: &Arc<App>) -> Result<(), Failure> {
    let guilds = guilds(app);
    if guilds.is_empty() {
        return Ok(());
    }

    let mut connection = app.database.get().await?;
    let due = queries::due(&mut connection, &guilds, BATCH).await?;
    drop(connection);

    for due in due {
        let mut connection = app.database.get().await?;
        if !queries::claim(&mut connection, due.channel_id).await? {
            continue;
        }
        drop(connection);

        if let Err(failure) = app.end_lock(due).await {
            let operation = "Could not unlock a channel whose lock expired.";
            app.report(&failure, operation, place(due));
        }
    }

    Ok(())
}

fn place(due: Due) -> Place<'static> {
    Place {
        channel_id: Some(due.channel_id),
        ..Place::server(due.guild_id)
    }
}

/// Ends every lockdown whose time is up.
pub async fn end_lockdowns(app: &Arc<App>) -> Result<(), Failure> {
    let guilds = guilds(app);
    if guilds.is_empty() {
        return Ok(());
    }

    let mut connection = app.database.get().await?;
    let due = queries::due_lockdowns(&mut connection, &guilds).await?;
    drop(connection);

    for due in due {
        if app.locks.lockdowns.is_on(due.guild_id) {
            continue;
        }

        let mut connection = app.database.get().await?;
        if !queries::claim_lockdown(&mut connection, due.guild_id).await? {
            continue;
        }
        drop(connection);

        if let Err(failure) = app.end_lockdown(due).await {
            let operation = "Could not end a lockdown that expired.";
            app.report(&failure, operation, Place::server(due.guild_id));
            // shortcut: tried again every 10 minutes without an end, give up after a day if that
            // gets noisy.
            let mut connection = app.database.get().await?;
            let at = Timestamp::now() + RETRY_MINUTES.minutes();
            queries::retry_lockdown_end(&mut connection, due, at).await?;
        }
    }

    Ok(())
}

impl App {
    async fn end_lockdown(self: &Arc<Self>, due: Due) -> Result<(), Failure> {
        let settings = self.settings.guild(due.guild_id).await?;
        let request = LockRequest {
            executor: self.myself(due.guild_id).await?,
            reason: Some("The lockdown expired.".to_owned()),
            expires_at: None,
        };
        let lockdown = Lockdown {
            is_start: false,
            channel_id: due.channel_id,
            is_silent: false,
            has_announcement: true,
        };

        self.run_lockdown(&settings, lockdown, request, None)
            .await
            .map(drop)
    }

    async fn end_lock(&self, due: Due) -> Result<(), Failure> {
        let Due {
            guild_id,
            channel_id,
        } = due;
        let channel = match self.discord.channel(guild_id, channel_id).await {
            Ok(channel) => channel,
            Err(error) => {
                if error.status() != Some(403) {
                    let operation = "Could not fetch a channel whose lock expired.";
                    self.report(&error.into(), operation, place(due));
                }
                return self.retry_lock(due, Problem::MissingAccess).await;
            }
        };

        // Only a channel that Discord says is gone takes its lock with it.
        let channel = channel.filter(|channel| LOCKABLE.contains(&channel.kind));
        let Some(channel) = channel else {
            self.failing().remove(&channel_id);
            return self.forget_locks(channel_id).await;
        };

        let settings = self.settings.guild(guild_id).await?;
        let request = LockRequest {
            executor: self.myself(guild_id).await?,
            reason: Some("The lock expired.".to_owned()),
            expires_at: None,
        };
        let problem = match self.unlock_channel(&settings, &channel, &request).await? {
            Outcome::MissingPermission("View Channel") => Problem::MissingAccess,
            Outcome::Changed => {
                self.failing().remove(&channel_id);
                self.audit.record(Event {
                    channel_id: Some(channel_id),
                    note: Some("Its lock ran out".to_owned()),
                    ..Event::new(guild_id, Action::ChannelUnlocked, Actor::repaint())
                });
                let variables = self.lock_variables(&settings, channel_id, &request);
                let message = settings.render("unlock.notification", variables)?;
                self.notify_locked(guild_id, &channel, message).await;

                return Ok(());
            }
            Outcome::Unchanged => {
                self.failing().remove(&channel_id);
                return Ok(());
            }
            _ => Problem::MissingPermissions,
        };

        self.retry_lock(due, problem).await
    }

    /// Tells a server that a channel can't be unlocked, and tries again later.
    async fn retry_lock(&self, due: Due, problem: Problem) -> Result<(), Failure> {
        let now = Timestamp::now();
        let retry_at = now + RETRY_MINUTES.minutes();
        let is_over = {
            let mut failing = self.failing();

            // A retry that never came was called off by a moderator, so this is another lock.
            failing.retain(|_, known| now <= known.retry_at + RETRY_MINUTES.minutes());
            let since = failing
                .get(&due.channel_id)
                .map_or(now, |known| known.since);
            let is_over = now >= since + GIVE_UP_HOURS.hours();
            if is_over {
                failing.remove(&due.channel_id);
            } else {
                failing.insert(due.channel_id, Failing { since, retry_at });
            }

            is_over
        };

        let operation = if is_over {
            "Unlock a channel whose timed lock ended. Repaint stopped trying after a day; unlock \
             it by hand."
        } else {
            "Unlock a channel whose timed lock ended. Repaint tries again every 10 minutes for a \
             day."
        };

        self.errors.record(Report {
            channel_id: Some(due.channel_id),
            ..Report::new(due.guild_id, problem, operation)
        });

        if !is_over {
            let mut connection = self.database.get().await?;
            queries::retry_end(&mut connection, due, retry_at).await?;
        }

        Ok(())
    }

    fn failing(
        &self,
    ) -> std::sync::MutexGuard<'_, std::collections::HashMap<crate::lib::utils::ChannelId, Failing>>
    {
        let failing = self.locks.failing.lock();
        failing.unwrap_or_else(PoisonError::into_inner)
    }
}

pub mod queries {
    use std::collections::HashMap;

    use diesel::{
        ExpressionMethods, OptionalExtension, QueryDsl, QueryResult, Queryable, upsert::excluded,
    };
    use diesel_async::{AsyncPgConnection, RunQueryDsl};
    use jiff::Timestamp;
    use repaint_database::tables::{channel_lock, channel_lock_expiration, lockdown_expiration};
    use twilight_model::{
        guild::Permissions,
        id::marker::{ChannelMarker, GuildMarker, RoleMarker},
    };

    use super::StoredLock;
    use crate::lib::utils::{ChannelId, GuildId, RoleId, SavedId};

    /// A lock or lockdown whose time is up.
    #[derive(Clone, Copy, Debug, Queryable)]
    pub struct Due {
        #[diesel(deserialize_as = SavedId<GuildMarker>)]
        pub guild_id: GuildId,
        /// The locked channel, or the one a lockdown started in.
        #[diesel(deserialize_as = SavedId<ChannelMarker>)]
        pub channel_id: ChannelId,
    }

    /// Gets what a channel's locks changed, by role.
    pub async fn stored(
        connection: &mut AsyncPgConnection,
        channel_id: ChannelId,
    ) -> QueryResult<HashMap<RoleId, StoredLock>> {
        let rows: Vec<(SavedId<RoleMarker>, i64, i64, bool)> = channel_lock::table
            .filter(channel_lock::channel_id.eq(channel_id.to_string()))
            .select((
                channel_lock::role_id,
                channel_lock::denied,
                channel_lock::allowed,
                channel_lock::created,
            ))
            .load(connection)
            .await?;

        let bits = |saved: i64| Permissions::from_bits_retain(saved as u64);
        let rows = rows.into_iter();

        Ok(rows
            .map(|(role_id, denied, allowed, is_created)| {
                let lock = StoredLock {
                    denied: bits(denied),
                    allowed: bits(allowed),
                    is_created,
                };
                (role_id.0, lock)
            })
            .collect())
    }

    pub async fn store(
        connection: &mut AsyncPgConnection,
        guild_id: GuildId,
        channel_id: ChannelId,
        locks: impl Iterator<Item = (RoleId, StoredLock)>,
    ) -> QueryResult<usize> {
        let rows: Vec<_> = locks
            .map(|(role_id, lock)| {
                (
                    channel_lock::channel_id.eq(channel_id.to_string()),
                    channel_lock::role_id.eq(role_id.to_string()),
                    channel_lock::guild_id.eq(guild_id.to_string()),
                    channel_lock::denied.eq(lock.denied.bits() as i64),
                    channel_lock::allowed.eq(lock.allowed.bits() as i64),
                    channel_lock::created.eq(lock.is_created),
                )
            })
            .collect();

        diesel::insert_into(channel_lock::table)
            .values(rows)
            .on_conflict((channel_lock::channel_id, channel_lock::role_id))
            .do_update()
            .set((
                channel_lock::denied.eq(excluded(channel_lock::denied)),
                channel_lock::allowed.eq(excluded(channel_lock::allowed)),
                channel_lock::created.eq(excluded(channel_lock::created)),
            ))
            .execute(connection)
            .await
    }

    /// Forgets what locks changed for some roles.
    pub async fn forget_roles(
        connection: &mut AsyncPgConnection,
        channel_id: ChannelId,
        roles: &[RoleId],
    ) -> QueryResult<usize> {
        let roles: Vec<_> = roles.iter().map(ToString::to_string).collect();
        diesel::delete(channel_lock::table)
            .filter(channel_lock::channel_id.eq(channel_id.to_string()))
            .filter(channel_lock::role_id.eq_any(roles))
            .execute(connection)
            .await
    }

    /// Forgets everything about a channel's locks.
    pub async fn forget(
        connection: &mut AsyncPgConnection,
        channel_id: ChannelId,
    ) -> QueryResult<()> {
        diesel::delete(channel_lock::table)
            .filter(channel_lock::channel_id.eq(channel_id.to_string()))
            .execute(connection)
            .await?;
        forget_end(connection, channel_id).await
    }

    pub async fn forget_end(
        connection: &mut AsyncPgConnection,
        channel_id: ChannelId,
    ) -> QueryResult<()> {
        diesel::delete(channel_lock_expiration::table)
            .filter(channel_lock_expiration::channel_id.eq(channel_id.to_string()))
            .execute(connection)
            .await
            .map(drop)
    }

    /// Sets when a channel is unlocked.
    pub async fn set_end(
        connection: &mut AsyncPgConnection,
        guild_id: GuildId,
        channel_id: ChannelId,
        at: Timestamp,
    ) -> QueryResult<()> {
        use channel_lock_expiration as expiration;

        diesel::insert_into(expiration::table)
            .values((
                expiration::channel_id.eq(channel_id.to_string()),
                expiration::guild_id.eq(guild_id.to_string()),
                expiration::expires_at.eq(at),
            ))
            .on_conflict(expiration::channel_id)
            .do_update()
            .set(expiration::expires_at.eq(at))
            .execute(connection)
            .await
            .map(drop)
    }

    /// Tries to unlock a channel again later, unless it was given another end meanwhile.
    pub async fn retry_end(
        connection: &mut AsyncPgConnection,
        due: Due,
        at: Timestamp,
    ) -> QueryResult<()> {
        use channel_lock_expiration as expiration;

        diesel::insert_into(expiration::table)
            .values((
                expiration::channel_id.eq(due.channel_id.to_string()),
                expiration::guild_id.eq(due.guild_id.to_string()),
                expiration::expires_at.eq(at),
            ))
            .on_conflict_do_nothing()
            .execute(connection)
            .await
            .map(drop)
    }

    /// Gets the locks whose time is up in some servers.
    pub async fn due(
        connection: &mut AsyncPgConnection,
        guilds: &[String],
        limit: i64,
    ) -> QueryResult<Vec<Due>> {
        use channel_lock_expiration as expiration;

        expiration::table
            .filter(expiration::guild_id.eq_any(guilds))
            .filter(expiration::expires_at.le(Timestamp::now()))
            .select((expiration::guild_id, expiration::channel_id))
            .limit(limit)
            .load(connection)
            .await
    }

    /// Takes the end of a lock, so it's only ended once. False means that it was changed meanwhile.
    pub async fn claim(
        connection: &mut AsyncPgConnection,
        channel_id: ChannelId,
    ) -> QueryResult<bool> {
        use channel_lock_expiration as expiration;

        let claimed = diesel::delete(expiration::table)
            .filter(expiration::channel_id.eq(channel_id.to_string()))
            .filter(expiration::expires_at.le(Timestamp::now()))
            .execute(connection)
            .await?;
        Ok(claimed > 0)
    }

    /// Sets when a server's lockdown ends, and where that's announced.
    pub async fn set_lockdown_end(
        connection: &mut AsyncPgConnection,
        guild_id: GuildId,
        channel_id: ChannelId,
        at: Timestamp,
    ) -> QueryResult<()> {
        use lockdown_expiration as expiration;

        diesel::insert_into(expiration::table)
            .values((
                expiration::guild_id.eq(guild_id.to_string()),
                expiration::starting_channel_id.eq(channel_id.to_string()),
                expiration::expires_at.eq(at),
            ))
            .on_conflict(expiration::guild_id)
            .do_update()
            .set((
                expiration::starting_channel_id.eq(excluded(expiration::starting_channel_id)),
                expiration::expires_at.eq(excluded(expiration::expires_at)),
            ))
            .execute(connection)
            .await
            .map(drop)
    }

    /// Tries to end a lockdown again later, unless another started meanwhile.
    pub async fn retry_lockdown_end(
        connection: &mut AsyncPgConnection,
        due: Due,
        at: Timestamp,
    ) -> QueryResult<()> {
        use lockdown_expiration as expiration;

        diesel::insert_into(expiration::table)
            .values((
                expiration::guild_id.eq(due.guild_id.to_string()),
                expiration::starting_channel_id.eq(due.channel_id.to_string()),
                expiration::expires_at.eq(at),
            ))
            .on_conflict_do_nothing()
            .execute(connection)
            .await
            .map(drop)
    }

    pub async fn forget_lockdown_end(
        connection: &mut AsyncPgConnection,
        guild_id: GuildId,
    ) -> QueryResult<()> {
        diesel::delete(lockdown_expiration::table)
            .filter(lockdown_expiration::guild_id.eq(guild_id.to_string()))
            .execute(connection)
            .await
            .map(drop)
    }

    /// Gets the servers whose lockdown should end.
    pub async fn due_lockdowns(
        connection: &mut AsyncPgConnection,
        guilds: &[String],
    ) -> QueryResult<Vec<Due>> {
        use lockdown_expiration as expiration;

        expiration::table
            .filter(expiration::guild_id.eq_any(guilds))
            .filter(expiration::expires_at.le(Timestamp::now()))
            .select((expiration::guild_id, expiration::starting_channel_id))
            .load(connection)
            .await
    }

    /// Takes the end of a lockdown, so it's only ended once.
    pub async fn claim_lockdown(
        connection: &mut AsyncPgConnection,
        guild_id: GuildId,
    ) -> QueryResult<bool> {
        use lockdown_expiration as expiration;

        let claimed: Option<String> = diesel::delete(expiration::table)
            .filter(expiration::guild_id.eq(guild_id.to_string()))
            .filter(expiration::expires_at.le(Timestamp::now()))
            .returning(expiration::guild_id)
            .get_result(connection)
            .await
            .optional()?;

        Ok(claimed.is_some())
    }
}
