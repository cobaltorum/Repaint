use std::sync::Arc;

use serde::Deserialize;
use serde_json::{Value, value::RawValue};
use twilight_http_ratelimiting::Method;

use super::{Discord, DiscordError, Request};
use crate::{
    cache::channel::Channel,
    ids::{ChannelId, GuildId},
};

#[derive(Deserialize)]
struct InGuild {
    guild_id: Option<GuildId>,
}

impl Discord {
    /// Gets a server's channel or thread, asking Discord if it isn't known. None means that it
    /// doesn't exist or belongs to another server.
    pub async fn channel(
        &self,
        guild_id: GuildId,
        id: ChannelId,
    ) -> Result<Option<Arc<Channel>>, DiscordError> {
        if let Some(channel) = self.cache.channel(guild_id, id) {
            return Ok(Some(channel));
        }
        let path = format!("channels/{id}");
        let Some(found) = self.find::<Box<RawValue>>(path).await? else {
            return Ok(None);
        };
        self.remember_channel(guild_id, &found)
    }

    /// Changes a channel's settings.
    pub async fn edit_channel(
        &self,
        guild_id: GuildId,
        id: ChannelId,
        changes: &Value,
        reason: Option<&str>,
    ) -> Result<Option<Arc<Channel>>, DiscordError> {
        let request = Request::new(Method::Patch, format!("channels/{id}")).json(changes)?;
        let changed: Box<RawValue> = self.send(request.reason(reason)).await?;
        self.remember_channel(guild_id, &changed)
    }

    fn remember_channel(
        &self,
        guild_id: GuildId,
        found: &RawValue,
    ) -> Result<Option<Arc<Channel>>, DiscordError> {
        let unexpected = |error: serde_json::Error| {
            DiscordError::Unexpected("a request for a channel".to_owned(), error.to_string())
        };
        let place: InGuild = serde_json::from_str(found.get()).map_err(unexpected)?;
        if place.guild_id != Some(guild_id) {
            return Ok(None);
        }
        let channel = serde_json::from_str(found.get()).map_err(unexpected)?;
        Ok(Some(self.cache.remember_channel(guild_id, channel)))
    }
}
