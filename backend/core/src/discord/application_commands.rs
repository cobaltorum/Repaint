use std::collections::HashMap;

use serde::Deserialize;
use serde_json::Value;
use twilight_http_ratelimiting::Method;
use twilight_model::id::{
    Id,
    marker::{ApplicationMarker, CommandMarker, GenericMarker},
};

use super::{Discord, DiscordError, Request};
use crate::ids::GuildId;

/// Who or where a server's own rule about a command is for.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PermissionTarget {
    Role,
    User,
    Channel,
}

/// A server's own rule about who may use a command, or where.
#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
pub struct CommandPermission {
    pub id: Id<GenericMarker>,
    #[serde(rename = "type", deserialize_with = "target")]
    pub target: PermissionTarget,
    #[serde(rename = "permission")]
    pub is_allowed: bool,
}

fn target<'de, D: serde::Deserializer<'de>>(input: D) -> Result<PermissionTarget, D::Error> {
    match u8::deserialize(input)? {
        1 => Ok(PermissionTarget::Role),
        2 => Ok(PermissionTarget::User),
        3 => Ok(PermissionTarget::Channel),
        other => Err(serde::de::Error::custom(format!("unknown type {other}"))),
    }
}

impl Discord {
    /// Replaces the commands registered in a server.
    ///
    /// # Returns
    ///
    /// The ID Discord gave each, by name.
    pub async fn register_commands(
        &self,
        application_id: Id<ApplicationMarker>,
        guild_id: GuildId,
        commands: &[Value],
    ) -> Result<HashMap<String, Id<CommandMarker>>, DiscordError> {
        #[derive(Deserialize)]
        struct Registered {
            id: Id<CommandMarker>,
            name: String,
        }

        let path = format!("applications/{application_id}/guilds/{guild_id}/commands");
        let request = Request::new(Method::Put, path).json(&commands)?;
        let registered: Vec<Registered> = self.send(request.impatient()).await?;
        Ok(registered
            .into_iter()
            .map(|command| (command.name, command.id))
            .collect())
    }

    /// Removes the commands registered everywhere.
    pub async fn remove_global_commands(
        &self,
        application_id: Id<ApplicationMarker>,
    ) -> Result<(), DiscordError> {
        let path = format!("applications/{application_id}/commands");
        let request = Request::new(Method::Put, path).json(&[(); 0])?;
        self.send::<serde::de::IgnoredAny>(request.impatient())
            .await
            .map(drop)
    }

    /// Gets a server's rules about who may use which command, by the command's ID. Those for
    /// every command are under the application's ID.
    pub async fn command_permissions(
        &self,
        application_id: Id<ApplicationMarker>,
        guild_id: GuildId,
    ) -> Result<HashMap<Id<GenericMarker>, Vec<CommandPermission>>, DiscordError> {
        #[derive(Deserialize)]
        struct Entry {
            id: Id<GenericMarker>,
            permissions: Vec<CommandPermission>,
        }

        let path = format!("applications/{application_id}/guilds/{guild_id}/commands/permissions");
        let entries: Vec<Entry> = self.send(Request::new(Method::Get, path)).await?;
        Ok(entries
            .into_iter()
            .map(|entry| (entry.id, entry.permissions))
            .collect())
    }
}
