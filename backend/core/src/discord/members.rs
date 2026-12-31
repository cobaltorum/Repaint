use std::sync::Arc;

use serde::{Deserialize, de::IgnoredAny};
use serde_json::{Value, json};
use twilight_http_ratelimiting::Method;

use super::{Discord, DiscordError, Request};
use crate::{
    cache::member::{Member, MemberPatch, User},
    ids::{GuildId, RoleId, UserId},
};

/// A user who's banned from a server.
#[derive(Clone, Debug, Deserialize)]
pub struct Ban {
    pub user: User,
    pub reason: Option<String>,
}

impl Discord {
    /// Gets a member, asking Discord if they weren't seen lately. None means that they aren't in
    /// the server.
    pub async fn member(
        &self,
        guild_id: GuildId,
        id: UserId,
    ) -> Result<Option<Arc<Member>>, DiscordError> {
        if let Some(member) = self.cache.member(guild_id, id) {
            return Ok(Some(member));
        }
        self.fresh_member(guild_id, id).await
    }

    /// Gets a member as they are now, whatever is remembered.
    pub async fn fresh_member(
        &self,
        guild_id: GuildId,
        id: UserId,
    ) -> Result<Option<Arc<Member>>, DiscordError> {
        let path = format!("guilds/{guild_id}/members/{id}");
        let found = self.find::<MemberPatch>(path).await?;
        Ok(found.and_then(|member| self.cache.remember_member(guild_id, member)))
    }

    /// Changes a member's nickname, roles or timeout.
    pub async fn edit_member(
        &self,
        guild_id: GuildId,
        id: UserId,
        changes: &Value,
        reason: Option<&str>,
    ) -> Result<Option<Arc<Member>>, DiscordError> {
        let path = format!("guilds/{guild_id}/members/{id}");
        let request = Request::new(Method::Patch, path).json(changes)?;
        let changed: MemberPatch = self.send(request.reason(reason)).await?;
        Ok(self.cache.remember_member(guild_id, changed))
    }

    pub async fn add_role(
        &self,
        guild_id: GuildId,
        id: UserId,
        role_id: RoleId,
        reason: &str,
    ) -> Result<(), DiscordError> {
        let path = format!("guilds/{guild_id}/members/{id}/roles/{role_id}");
        let request = Request::new(Method::Put, path).reason(Some(reason));
        self.send::<IgnoredAny>(request).await.map(drop)
    }

    pub async fn kick(
        &self,
        guild_id: GuildId,
        id: UserId,
        reason: Option<&str>,
    ) -> Result<(), DiscordError> {
        let path = format!("guilds/{guild_id}/members/{id}");
        let request = Request::new(Method::Delete, path).reason(reason);
        self.send::<IgnoredAny>(request).await.map(drop)
    }

    /// Bans someone, who doesn't need to be in the server.
    ///
    /// # Arguments
    ///
    /// * `delete_seconds` - How much of their latest messages Discord deletes.
    pub async fn create_ban(
        &self,
        guild_id: GuildId,
        id: UserId,
        delete_seconds: i64,
        reason: Option<&str>,
    ) -> Result<(), DiscordError> {
        let request = Request::new(Method::Put, format!("guilds/{guild_id}/bans/{id}"))
            .json(&json!({ "delete_message_seconds": delete_seconds }))?;
        self.send::<IgnoredAny>(request.reason(reason))
            .await
            .map(drop)
    }

    pub async fn remove_ban(
        &self,
        guild_id: GuildId,
        id: UserId,
        reason: Option<&str>,
    ) -> Result<(), DiscordError> {
        let path = format!("guilds/{guild_id}/bans/{id}");
        let request = Request::new(Method::Delete, path).reason(reason);
        self.send::<IgnoredAny>(request).await.map(drop)
    }

    /// Gets a user, asking Discord if they weren't seen lately.
    pub async fn user(&self, id: UserId) -> Result<Option<Arc<User>>, DiscordError> {
        if let Some(user) = self.cache.user(id) {
            return Ok(Some(user));
        }
        let found = self.find::<User>(format!("users/{id}")).await?;
        Ok(found.map(|user| self.cache.remember_user(user)))
    }

    /// Gets a user's ban, or none when they aren't banned.
    pub async fn ban(&self, guild_id: GuildId, id: UserId) -> Result<Option<Ban>, DiscordError> {
        self.find(format!("guilds/{guild_id}/bans/{id}")).await
    }

    /// Gets something, or none when it doesn't exist.
    pub(super) async fn find<Found: serde::de::DeserializeOwned>(
        &self,
        path: String,
    ) -> Result<Option<Found>, DiscordError> {
        match self.send(Request::new(Method::Get, path)).await {
            Ok(found) => Ok(Some(found)),
            Err(error) if error.is_not_found() => Ok(None),
            Err(error) => Err(error),
        }
    }
}
