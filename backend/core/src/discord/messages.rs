use std::sync::PoisonError;

use jiff::Timestamp;
use repaint_responses::Object;
use repaint_service::protocol::messages::{FORWARD_REFERENCE, message_text};
use serde::{Deserialize, de::IgnoredAny};
use serde_json::{Value, json};
use twilight_http_ratelimiting::Method;
use twilight_model::id::{
    Id,
    marker::{StickerMarker, WebhookMarker},
};

use super::{Attachment, Discord, DiscordError, File, Request};
use crate::{
    cache::{fields::or_default, member::User},
    ids::{ChannelId, GuildId, MessageId, UserId, created_at},
    messages::Message,
    variables::time,
};

/// A message Repaint sent.
#[derive(Clone, Copy, Debug, Deserialize)]
pub struct SentMessage {
    pub id: MessageId,
    pub channel_id: ChannelId,
}

/// A message as Discord describes it, besides its server, which isn't always there.
#[derive(Clone, Debug, Deserialize)]
pub struct ReceivedMessage {
    pub id: MessageId,
    pub channel_id: ChannelId,
    pub author: User,
    /// 0 for an ordinary message and 19 for a reply. The rest are Discord's own.
    #[serde(rename = "type", default)]
    pub kind: u8,
    pub edited_timestamp: Option<twilight_model::util::Timestamp>,
    /// Set when a webhook sent it.
    pub webhook_id: Option<Id<WebhookMarker>>,
    #[serde(default, deserialize_with = "or_default")]
    content: String,
    #[serde(default)]
    pub attachments: Vec<Attachment>,
    #[serde(default, deserialize_with = "or_default")]
    embeds: Vec<Value>,
    #[serde(default, deserialize_with = "or_default")]
    components: Vec<Value>,
    #[serde(default, deserialize_with = "or_default")]
    sticker_items: Vec<Sticker>,
    message_reference: Option<Reference>,
    /// The message it replies to, when Discord sends that along.
    pub referenced_message: Option<Box<ReceivedMessage>>,
    /// What it forwards.
    #[serde(default, deserialize_with = "or_default")]
    message_snapshots: Vec<Forwarded>,
}

#[derive(Clone, Debug, Deserialize)]
struct Sticker {
    id: Id<StickerMarker>,
}

#[derive(Clone, Debug, Deserialize)]
struct Reference {
    #[serde(rename = "type", default)]
    kind: u8,
    message_id: Option<MessageId>,
    channel_id: Option<ChannelId>,
}

#[derive(Clone, Debug, Deserialize)]
struct Forwarded {
    message: ForwardedMessage,
}

#[derive(Clone, Debug, Deserialize)]
struct ForwardedMessage {
    #[serde(default, deserialize_with = "or_default")]
    content: String,
    #[serde(default, deserialize_with = "or_default")]
    attachments: Vec<Attachment>,
}

impl ReceivedMessage {
    pub fn is_by_bot(&self) -> bool {
        self.author.bot || self.webhook_id.is_some()
    }

    /// Gets its text, with that of what it forwards.
    pub fn text(&self) -> Option<String> {
        let forwarded = self.message_snapshots.iter();
        let forwarded = forwarded.map(|forwarded| forwarded.message.content.as_str());
        message_text(Some(&self.content), forwarded)
    }

    /// Gets the message it replies to.
    pub fn reference_id(&self) -> Option<MessageId> {
        let reference = self.message_reference.as_ref()?;
        // Forwards also point at a message, possibly in another server.
        let is_reply = reference.kind != FORWARD_REFERENCE;
        reference.message_id.filter(|_| is_reply)
    }

    /// Gets the channel of the message it replies to or forwards.
    pub fn reference_channel_id(&self) -> Option<ChannelId> {
        self.message_reference.as_ref()?.channel_id
    }

    /// Gets when its author last edited it. Discord also changes messages by itself, such as to
    /// add an embed, which isn't an edit.
    pub fn edited_at(&self) -> Option<Timestamp> {
        self.edited_timestamp.map(time)
    }

    /// Gets the addresses of its files, then those of what it forwards.
    pub fn attachment_urls(&self) -> Vec<String> {
        let forwarded = self.message_snapshots.iter();
        let forwarded = forwarded.flat_map(|forwarded| &forwarded.message.attachments);
        let files = self.attachments.iter().chain(forwarded);
        files.map(|file| file.url.clone()).collect()
    }

    /// Describes it the way the relay would store it.
    pub fn stored(&self, guild_id: GuildId) -> Message {
        Message {
            id: self.id,
            guild_id,
            author_id: self.author.id,
            is_by_bot: self.is_by_bot(),
            channel_id: self.channel_id,
            sticker_id: self.sticker_items.first().map(|sticker| sticker.id),
            created_at: Timestamp::from_millisecond(created_at(self.id)).unwrap_or_default(),
            reference_id: self.reference_id(),
            attachment_urls: self.attachment_urls(),
            embeds: self.embeds.clone(),
            components: self.components.clone(),
            content: self.text(),
            is_deleted: false,
        }
    }
}

/// The most channels of direct messages that are remembered.
const MAX_DIRECT_MESSAGES: usize = 10_000;

impl Discord {
    /// Sends someone a direct message.
    pub async fn message_user(
        &self,
        id: UserId,
        body: &Object,
    ) -> Result<SentMessage, DiscordError> {
        #[derive(Deserialize)]
        struct Channel {
            id: ChannelId,
        }

        let lock = || {
            let channels = self.direct_messages.lock();
            channels.unwrap_or_else(PoisonError::into_inner)
        };
        let known = lock().get(&id).copied();
        let channel_id = match known {
            Some(channel_id) => channel_id,
            None => {
                let request = Request::new(Method::Post, "users/@me/channels".to_owned())
                    .json(&json!({ "recipient_id": id }))?;
                let channel: Channel = self.send(request).await?;
                let mut channels = lock();
                if channels.len() >= MAX_DIRECT_MESSAGES {
                    channels.clear();
                }
                channels.insert(id, channel.id);
                channel.id
            }
        };
        self.create_message(channel_id, body, &[]).await
    }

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

    pub async fn message(
        &self,
        channel_id: ChannelId,
        id: MessageId,
    ) -> Result<Option<ReceivedMessage>, DiscordError> {
        self.find(format!("channels/{channel_id}/messages/{id}"))
            .await
    }

    pub async fn edit_message(
        &self,
        channel_id: ChannelId,
        id: MessageId,
        body: &Object,
    ) -> Result<SentMessage, DiscordError> {
        let path = format!("channels/{channel_id}/messages/{id}");
        self.send(Request::new(Method::Patch, path).json(body)?)
            .await
    }

    /// Deletes 2 to 100 messages that are at most 14 days old.
    pub async fn delete_messages(
        &self,
        channel_id: ChannelId,
        ids: &[MessageId],
        reason: Option<&str>,
    ) -> Result<(), DiscordError> {
        let path = format!("channels/{channel_id}/messages/bulk-delete");
        let request = Request::new(Method::Post, path).json(&json!({ "messages": ids }))?;
        self.send::<IgnoredAny>(request.reason(reason))
            .await
            .map(drop)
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

    pub async fn pin_message(
        &self,
        channel_id: ChannelId,
        id: MessageId,
        reason: &str,
    ) -> Result<(), DiscordError> {
        self.change_pin(Method::Put, channel_id, id, reason).await
    }

    pub async fn unpin_message(
        &self,
        channel_id: ChannelId,
        id: MessageId,
        reason: &str,
    ) -> Result<(), DiscordError> {
        self.change_pin(Method::Delete, channel_id, id, reason)
            .await
    }

    async fn change_pin(
        &self,
        method: Method,
        channel_id: ChannelId,
        id: MessageId,
        reason: &str,
    ) -> Result<(), DiscordError> {
        let path = format!("channels/{channel_id}/messages/pins/{id}");
        let request = Request::new(method, path).reason(Some(reason));
        self.send::<IgnoredAny>(request).await.map(drop)
    }
}
