//! What members may do to each other.

use std::{cmp::Reverse, sync::Arc};

use jiff::Timestamp;
use twilight_model::{channel::ChannelType, guild::Permissions};

use crate::{
    app::App,
    lib::{
        audit_log::Actor,
        cache::{Cache, Channel, Member},
        handling::{Failure, Place, find_command},
        settings::GuildSettings,
        utils::{ChannelId, GuildId, UserId},
    },
};

/// What a moderator can have Repaint do for them.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Delegated {
    Warn,
    Mute,
    Unmute,
    Kick,
    Ban,
    Unban,
    Delete,
}

impl Delegated {
    /// Gets the command that does it, and the permission Discord itself would want.
    fn requirement(self) -> (&'static str, Option<(Permissions, &'static str)>) {
        let timeout = Some((Permissions::MODERATE_MEMBERS, "Timeout Members"));
        let ban = Some((Permissions::BAN_MEMBERS, "Ban Members"));
        match self {
            Self::Warn => ("warn", None),
            Self::Mute => ("mute", timeout),
            Self::Unmute => ("unmute", timeout),
            Self::Kick => ("kick", Some((Permissions::KICK_MEMBERS, "Kick Members"))),
            Self::Ban => ("ban", ban),
            Self::Unban => ("unban", ban),
            Self::Delete => (
                "purge",
                Some((Permissions::MANAGE_MESSAGES, "Manage Messages")),
            ),
        }
    }
}

impl Member {
    pub fn is_timed_out(&self) -> bool {
        self.timeout_end().is_some_and(|end| end > Timestamp::now())
    }

    /// Gets when their timeout ends or ended.
    pub fn timeout_end(&self) -> Option<Timestamp> {
        let end = self.communication_disabled_until?;
        Timestamp::from_microsecond(end.as_micros()).ok()
    }
}

impl Cache {
    /// Whether a member is above another in the server's roles, so Discord would let them act on
    /// the other.
    pub fn outranks(&self, guild_id: GuildId, member: &Member, other: &Member) -> bool {
        let Some(guild) = self.guild(guild_id) else {
            return false;
        };
        if member.id() == other.id() || other.id() == guild.owner_id {
            return false;
        }
        if member.id() == guild.owner_id {
            return true;
        }

        let rank = |member| {
            let role = self.highest_role(guild_id, member)?;
            Some((role.position, Reverse(role.id)))
        };

        match (rank(member), rank(other)) {
            (Some(own), Some(theirs)) => own > theirs,
            _ => false,
        }
    }
}

impl App {
    /// Gets Repaint as a member of a server.
    pub async fn myself(&self, guild_id: GuildId) -> Result<Arc<Member>, Failure> {
        let missing = || Failure::Other(format!("Repaint isn't in server {guild_id}"));
        let me = self.cache.me().ok_or_else(missing)?;
        let member = self.discord.member(guild_id, me.user.id).await?;
        member.ok_or_else(missing)
    }

    /// Names who ran a command for the audit log. What ends on its own runs as Repaint.
    pub fn actor(&self, executor_id: UserId) -> Actor {
        if self.cache.me().is_some_and(|me| me.user.id == executor_id) {
            Actor::repaint()
        } else {
            Actor::moderator(executor_id)
        }
    }

    /// Finds what keeps a member from doing something through Repaint.
    ///
    /// # Arguments
    ///
    /// * `channel_id` - Where they'd do it, for what depends on the channel.
    /// * `needs_command` - Whether they must be allowed to use the command that does it.
    ///
    /// # Returns
    ///
    /// The reason, such as "you're timed out", or none when they may.
    pub async fn missing_permission(
        &self,
        settings: &GuildSettings,
        member: &Member,
        action: Delegated,
        channel_id: Option<ChannelId>,
        needs_command: bool,
    ) -> Result<Option<String>, Failure> {
        let (command, permission) = action.requirement();
        let own = self.cache.permissions(settings.id, member);
        if own.contains(Permissions::ADMINISTRATOR) {
            return Ok(None);
        }
        if member.is_timed_out() {
            return Ok(Some("you're timed out".to_owned()));
        }

        if needs_command {
            let may_use = match find_command(command) {
                Some(command) => self.may_use(settings, member, command).await?,
                None => false,
            };
            if !may_use {
                return Ok(Some(format!("you can't use /{command}")));
            }
        }

        let Some((permission, name)) = permission else {
            return Ok(None);
        };

        let has = match channel_id {
            Some(id) => self
                .cache
                .channel_permissions(settings.id, id, member)
                .unwrap_or(Permissions::empty()),
            None => own,
        };
        if has.contains(permission) {
            return Ok(None);
        }

        let place = channel_id.map(|id| format!(" in <#{id}>"));

        Ok(Some(format!(
            "you need the {name} permission{}",
            place.unwrap_or_default()
        )))
    }

    /// Finds a channel if a member can see it, with what they may do there.
    fn in_sight(
        &self,
        guild_id: GuildId,
        channel: &Channel,
        viewer: &Member,
    ) -> Option<Permissions> {
        let parent;
        let place = if channel.is_thread() {
            parent = self.cache.channel(guild_id, channel.parent_id?)?;
            &*parent
        } else {
            channel
        };
        if place.is_hidden() {
            return None;
        }

        let permissions = self.cache.channel_permissions(guild_id, place.id, viewer)?;
        let is_private = channel.kind == ChannelType::PrivateThread;
        let can_see = permissions.contains(Permissions::VIEW_CHANNEL)
            && (!is_private || permissions.contains(Permissions::MANAGE_THREADS));

        can_see.then_some(permissions)
    }

    /// Gets a channel's name, or none when a member can't see it.
    pub fn visible_channel_name(
        &self,
        guild_id: GuildId,
        channel_id: ChannelId,
        viewer: &Member,
    ) -> Option<String> {
        let channel = self.cache.channel(guild_id, channel_id)?;
        self.in_sight(guild_id, &channel, viewer)?;
        Some(channel.name.as_deref()?.to_owned())
    }

    /// Whether a member can read a channel's messages in Discord.
    pub async fn can_read_channel(
        &self,
        guild_id: GuildId,
        channel_id: ChannelId,
        viewer: &Member,
    ) -> bool {
        let channel = match self.discord.channel(guild_id, channel_id).await {
            Ok(channel) => channel,
            Err(error) => {
                if error.status() != Some(403) {
                    let place = Place {
                        guild_id: Some(guild_id),
                        ..Place::default()
                    };
                    let operation = "Could not read a flagged message's channel.";
                    self.report(&error.into(), operation, place);
                }

                None
            }
        };
        let Some(channel) = channel else { return false };
        let Some(permissions) = self.in_sight(guild_id, &channel, viewer) else {
            return false;
        };

        let is_voice = matches!(
            channel.kind,
            ChannelType::GuildVoice | ChannelType::GuildStageVoice
        );

        permissions.contains(Permissions::READ_MESSAGE_HISTORY)
            && (!is_voice || permissions.contains(Permissions::CONNECT))
    }
}
