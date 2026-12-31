use repaint_responses::Object;
use serde::{Deserialize, de::IgnoredAny};
use twilight_http_ratelimiting::Method;

use super::{Discord, DiscordError, File, Request};
use crate::ids::{ChannelId, MessageId};

/// A message Repaint sent.
#[derive(Clone, Copy, Debug, Deserialize)]
pub struct SentMessage {
    pub id: MessageId,
    pub channel_id: ChannelId,
}

impl Discord {
    pub async fn create_message(
        &self,
        channel_id: ChannelId,
        body: &Object,
        files: &[File],
    ) -> Result<SentMessage, DiscordError> {
        let path = format!("channels/{channel_id}/messages");
        let request = Request::new(Method::Post, path).json(body)?;
        self.send(request.files(files)).await
    }

    pub async fn delete_message(
        &self,
        channel_id: ChannelId,
        id: MessageId,
        reason: Option<&str>,
    ) -> Result<(), DiscordError> {
        let path = format!("channels/{channel_id}/messages/{id}");
        let request = Request::new(Method::Delete, path).reason(reason);
        self.send::<IgnoredAny>(request).await.map(drop)
    }
}
