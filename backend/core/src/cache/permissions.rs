//! What members may do, worked out the way Discord does.

use std::time::{SystemTime, UNIX_EPOCH};

use twilight_model::{channel::permission_overwrite::PermissionOverwriteType, guild::Permissions};

use crate::{
    cache::{Cache, GuildState, channel::Channel, member::Member},
    ids::{ChannelId, GuildId},
};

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

        let (mut allow, mut deny) = (Permissions::empty(), Permissions::empty());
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
