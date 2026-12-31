use std::sync::Arc;

use serde::Deserialize;
use twilight_http_ratelimiting::Method;

use super::{Discord, DiscordError, Request};
use crate::{
    cache::member::{Member, MemberPatch, User},
    ids::{GuildId, UserId},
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
        let path = format!("guilds/{guild_id}/members/{id}");
        let found = self.find::<MemberPatch>(path).await?;
        Ok(found.and_then(|member| self.cache.remember_member(guild_id, member)))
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
