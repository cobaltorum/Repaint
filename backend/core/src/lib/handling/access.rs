use std::{
    collections::HashMap,
    sync::{Arc, Mutex, MutexGuard, PoisonError, RwLock},
};

use serde::Deserialize;
use tokio::sync::OnceCell;
use twilight_model::{
    guild::Permissions,
    id::{Id, marker::GenericMarker},
};

use super::{AnyCommand, Command, Failure, Reply, find_command};
use crate::{
    app::App,
    lib::{
        cache::{Channel, Member},
        custom_commands::CustomCommand,
        discord::{CommandPermission, PermissionTarget},
        settings::GuildSettings,
        utils::{ChannelId, GuildId, lock},
        variables::{member_variables, object},
    },
};

/// A server's rules by the command they're for. Those for every command are under Repaint's own
/// ID.
type Rules = RwLock<HashMap<Id<GenericMarker>, Vec<CommandPermission>>>;

/// What's checked to know who may use a command.
#[derive(Clone, Copy)]
pub struct Gate<'a> {
    name: &'a str,
    /// What members need, unless the server says otherwise.
    permissions: Option<Permissions>,
}

impl<'a> From<&'a Command> for Gate<'a> {
    fn from(command: &'a Command) -> Self {
        Self {
            name: command.name,
            permissions: command.permissions,
        }
    }
}

impl<'a> From<&'a Arc<CustomCommand>> for Gate<'a> {
    fn from(command: &'a Arc<CustomCommand>) -> Self {
        Self {
            name: command.name(),
            permissions: command.permissions(),
        }
    }
}

impl<'a> From<&'a AnyCommand> for Gate<'a> {
    fn from(command: &'a AnyCommand) -> Self {
        match command {
            AnyCommand::BuiltIn(command) => (*command).into(),
            AnyCommand::Custom(command) => command.into(),
        }
    }
}

/// Why a command can't be used in a channel.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ChannelRefusal {
    /// The member can't use any app's commands in the server.
    Server,
    /// The member can't use any app's commands in the channel.
    Channel,
    /// This command is off in the channel.
    OneCommand,
    /// Every one of Repaint's commands is off in the channel.
    AllCommands,
}

/// Which commands members may use where, as servers set it up in Discord's own settings. Discord
/// checks that itself for its command menu, but not for commands typed as messages.
#[derive(Default)]
pub struct CommandAccess {
    guilds: Mutex<HashMap<GuildId, Arc<OnceCell<Rules>>>>,
}

impl CommandAccess {
    /// Replaces a command's rules with what an event says.
    pub fn change(&self, data: &str) -> Result<(), serde_json::Error> {
        #[derive(Deserialize)]
        struct Changed {
            id: Id<GenericMarker>,
            guild_id: GuildId,
            permissions: Vec<CommandPermission>,
        }

        let changed: Changed = serde_json::from_str(data)?;
        let guild = self.lock().get(&changed.guild_id).cloned();
        if let Some(rules) = guild.as_ref().and_then(|guild| guild.get()) {
            let mut rules = rules.write().unwrap_or_else(PoisonError::into_inner);
            rules.insert(changed.id, changed.permissions);
        }

        Ok(())
    }

    /// Forgets a server's rules, so they're asked for again. Changes to them may have been missed.
    pub fn forget(&self, guild_id: GuildId) {
        self.lock().remove(&guild_id);
    }

    // Nothing panics halfway through a change, so what a poisoned lock holds is still right.
    fn lock(&self) -> MutexGuard<'_, HashMap<GuildId, Arc<OnceCell<Rules>>>> {
        lock(&self.guilds)
    }
}

impl App {
    /// Checks whether a member may use a command at all.
    pub async fn may_use(
        &self,
        settings: &GuildSettings,
        member: &Member,
        command: impl Into<Gate<'_>>,
    ) -> Result<bool, Failure> {
        let command = command.into();
        let permissions = self.cache.permissions(settings.id, member);
        if permissions.contains(Permissions::ADMINISTRATOR) {
            return Ok(true);
        }

        // No permission at all means that only administrators may.
        let by_default = command
            .permissions
            .is_none_or(|needed| !needed.is_empty() && permissions.contains(needed));
        let (rules, _) = self.rules(settings.id, command).await?;

        Ok(for_member(&rules, settings.id, member).unwrap_or(by_default))
    }

    /// Checks whether a member may use a command in a channel. This doesn't check whether they may
    /// use it at all.
    pub async fn refusal_in(
        &self,
        settings: &GuildSettings,
        member: &Member,
        channel: &Channel,
        command: impl Into<Gate<'_>>,
    ) -> Result<Option<ChannelRefusal>, Failure> {
        let command = command.into();
        let permissions = self.cache.permissions(settings.id, member);
        if permissions.contains(Permissions::ADMINISTRATOR) {
            return Ok(None);
        }
        if !permissions.contains(Permissions::USE_SLASH_COMMANDS) {
            return Ok(Some(ChannelRefusal::Server));
        }

        let here = self
            .cache
            .channel_permissions(settings.id, channel.id, member)
            .unwrap_or(Permissions::empty());
        if !here.contains(Permissions::USE_SLASH_COMMANDS) {
            return Ok(Some(ChannelRefusal::Channel));
        }

        let (rules, is_own) = self.rules(settings.id, command).await?;

        Ok(match for_channel(&rules, settings.id, channel) {
            Some(false) if is_own => Some(ChannelRefusal::OneCommand),
            Some(false) => Some(ChannelRefusal::AllCommands),
            _ => None,
        })
    }

    /// Checks whether a member may use a command in a channel, for what does the same as the command
    /// in another way.
    ///
    /// # Returns
    ///
    /// The reply that says they may not.
    pub async fn command_refusal(
        &self,
        settings: &GuildSettings,
        member: &Member,
        channel_id: Option<ChannelId>,
        name: &str,
    ) -> Result<Option<Reply>, Failure> {
        let refuse = |key| {
            let mut variables = member_variables("executor", &self.cache, settings.id, member);
            variables.extend(object!({ "command_name": name }));
            settings.reply(key, variables).map(Some)
        };
        let command = find_command(name)
            .ok_or_else(|| Failure::Other(format!("Repaint has no command \"{name}\"")))?;
        if !settings.data.is_command_on(name) {
            return refuse("command.disabled");
        }
        if !self.may_use(settings, member, command).await? {
            return refuse("command.permission_denied");
        }

        let channel = match channel_id {
            Some(id) => self.discord.channel(settings.id, id).await.ok().flatten(),
            None => None,
        };
        if let Some(channel) = channel {
            let refusal = self.refusal_in(settings, member, &channel, command);
            if refusal.await?.is_some() {
                return refuse("command.permission_denied");
            }
        }

        Ok(None)
    }

    /// Gets the rules that count for a command, and whether they're its own.
    async fn rules(
        &self,
        guild_id: GuildId,
        command: Gate<'_>,
    ) -> Result<(Vec<CommandPermission>, bool), Failure> {
        let Some(me) = self.cache.me() else {
            return Ok((Vec::new(), false));
        };

        let guild = Arc::clone(self.access.lock().entry(guild_id).or_default());
        let rules = guild
            .get_or_try_init(|| async {
                let discord = &self.discord;
                let rules = discord.command_permissions(me.application_id, guild_id);
                rules.await.map(RwLock::new)
            })
            .await?;

        let id = self.registration.command_id(guild_id, command.name).await?;

        let rules = rules.read().unwrap_or_else(PoisonError::into_inner);
        if let Some(own) = id.and_then(|id| rules.get(&id.cast())) {
            return Ok((own.clone(), true));
        }

        let general = rules.get(&me.application_id.cast()).cloned();

        Ok((general.unwrap_or_default(), false))
    }
}

/// Gets what the rules say about a member. Their own rule counts before their roles', and one
/// role that's allowed is enough.
fn for_member(rules: &[CommandPermission], guild_id: GuildId, member: &Member) -> Option<bool> {
    let own = rules
        .iter()
        .find(|rule| rule.target == PermissionTarget::User && rule.id == member.id().cast());
    if let Some(own) = own {
        return Some(own.is_allowed);
    }

    rules
        .iter()
        .filter(|rule| rule.target == PermissionTarget::Role)
        .filter(|rule| rule.id == guild_id.cast() || member.roles.contains(&rule.id.cast()))
        .map(|rule| rule.is_allowed)
        .reduce(|one, other| one || other)
}

/// Gets what the rules say about a channel.
fn for_channel(rules: &[CommandPermission], guild_id: GuildId, channel: &Channel) -> Option<bool> {
    let id = if channel.is_thread() {
        channel.parent_id
    } else {
        Some(channel.id)
    };
    let find = |id: Id<GenericMarker>| {
        rules
            .iter()
            .find(|rule| rule.target == PermissionTarget::Channel && rule.id == id)
            .map(|rule| rule.is_allowed)
    };

    // Discord writes "every channel" as the server's ID minus one.
    let everywhere = || Id::new_checked(guild_id.get() - 1).and_then(find);

    id.and_then(|id| find(id.cast())).or_else(everywhere)
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    fn rule(target: PermissionTarget, id: u64, is_allowed: bool) -> CommandPermission {
        CommandPermission {
            id: Id::new(id),
            target,
            is_allowed,
        }
    }

    fn member() -> Member {
        serde_json::from_value(json!({
            "user": { "id": "5", "username": "ada" }, "roles": ["21", "22"],
        }))
        .unwrap()
    }

    #[test]
    fn checks_members_like_discord() {
        use PermissionTarget::{Role, User};
        let check = |rules: &[CommandPermission]| for_member(rules, Id::new(100), &member());

        assert_eq!(check(&[]), None);
        assert_eq!(check(&[rule(Role, 23, true)]), None);
        assert_eq!(check(&[rule(Role, 21, false)]), Some(false));
        assert_eq!(
            check(&[rule(Role, 21, false), rule(Role, 22, true)]),
            Some(true)
        );
        assert_eq!(
            check(&[rule(Role, 21, true), rule(User, 5, false)]),
            Some(false)
        );

        // Everyone's role has the server's ID.
        assert_eq!(check(&[rule(Role, 100, false)]), Some(false));
    }

    #[test]
    fn checks_channels_like_discord() {
        use PermissionTarget::Channel as Place;
        let channel = |kind: u8| -> Channel {
            let channel = json!({ "id": "7", "type": kind, "parent_id": "8" });
            serde_json::from_value(channel).unwrap()
        };
        let check = |rules: &[CommandPermission], channel: &Channel| {
            for_channel(rules, Id::new(100), channel)
        };

        let rules = [rule(Place, 99, false), rule(Place, 7, true)];
        assert_eq!(check(&rules, &channel(0)), Some(true));
        assert_eq!(check(&rules, &channel(11)), Some(false));
        assert_eq!(check(&[rule(Place, 8, false)], &channel(11)), Some(false));
        assert_eq!(check(&[rule(Place, 8, false)], &channel(0)), None);
    }
}
