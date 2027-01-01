use std::sync::PoisonError;

use jiff::Timestamp;
use repaint_responses::Object;
use repaint_service::protocol::messages::{FORWARD_REFERENCE, message_text};
use serde::{Deserialize, Serialize, de::IgnoredAny};
use serde_json::{Value, json};
use twilight_http_ratelimiting::Method;
use twilight_model::id::{
    Id,
    marker::{ApplicationMarker, AttachmentMarker, StickerMarker, WebhookMarker},
};

use super::{Discord, DiscordError, File, Request};
use crate::lib::{
    cache::{Me, User, or_default},
    handling::Interaction,
    messages::Message,
    utils::{ChannelId, GuildId, MessageId, UserId, created_at},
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

/// A webhook Repaint posts through. Anyone who has its token can too, so it's never logged.
#[derive(Clone)]
pub struct Webhook {
    pub id: Id<WebhookMarker>,
    token: String,
}

/// A message from a webhook.
#[derive(Clone, Debug, Deserialize)]
pub struct WebhookMessage {
    pub id: MessageId,
    pub channel_id: ChannelId,
    #[serde(default)]
    pub flags: u64,
    #[serde(default)]
    pub attachments: Vec<Attachment>,
}

/// Where a webhook posts, and which application made it.
#[derive(Clone, Copy, Debug, Deserialize)]
pub struct WebhookPlace {
    pub guild_id: Option<GuildId>,
    pub channel_id: Option<ChannelId>,
    pub application_id: Option<Id<ApplicationMarker>>,
}

/// A webhook as a server's settings list it.
#[derive(Deserialize)]
pub struct ChannelWebhook {
    id: Id<WebhookMarker>,
    pub guild_id: Option<GuildId>,
    pub channel_id: Option<ChannelId>,
    pub application_id: Option<Id<ApplicationMarker>>,
    user: Option<WebhookMaker>,
    /// Only there when Repaint can post through it.
    token: Option<String>,
}

#[derive(Deserialize)]
struct WebhookMaker {
    id: UserId,
}

impl ChannelWebhook {
    /// Whether Repaint made it.
    pub fn is_by(&self, me: &Me) -> bool {
        self.application_id == Some(me.application_id)
            || self.user.as_ref().is_some_and(|user| user.id == me.user.id)
    }

    /// Gets its URL. Anyone who has it can post, so it's never logged.
    pub fn url(&self) -> Option<String> {
        let token = self.token.as_deref().filter(|token| !token.is_empty())?;
        let id = self.id;
        Some(format!("https://discord.com/api/webhooks/{id}/{token}"))
    }
}

impl Discord {
    pub async fn channel_webhooks(
        &self,
        channel_id: ChannelId,
    ) -> Result<Vec<ChannelWebhook>, DiscordError> {
        let path = format!("channels/{channel_id}/webhooks");
        self.send(Request::new(Method::Get, path)).await
    }

    /// Gets a webhook, or none when it's gone.
    pub async fn channel_webhook(
        &self,
        id: Id<WebhookMarker>,
    ) -> Result<Option<ChannelWebhook>, DiscordError> {
        self.find(format!("webhooks/{id}")).await
    }

    pub async fn delete_webhook(&self, id: Id<WebhookMarker>) -> Result<(), DiscordError> {
        let request = Request::new(Method::Delete, format!("webhooks/{id}"));
        match self.send::<IgnoredAny>(request).await {
            Err(error) if !error.is_not_found() => Err(error),
            _ => Ok(()),
        }
    }
}

/// A file on a message.
#[derive(Clone, Debug, Deserialize)]
pub struct Attachment {
    pub id: Id<AttachmentMarker>,
    pub filename: String,
    pub content_type: Option<String>,
    #[serde(default)]
    pub size: u64,
    #[serde(default)]
    pub url: String,
}

impl Webhook {
    /// Reads a webhook's URL, or none when it isn't one.
    pub fn parse(url: &str) -> Option<Self> {
        let mut parts = url.split_once("/webhooks/")?.1.split(['/', '?', '#']);
        let id = parts.next()?.parse().ok()?;
        let token = parts.next().filter(|token| !token.is_empty())?.to_owned();
        Some(Self { id, token })
    }

    fn message(&self, id: MessageId) -> String {
        format!("webhooks/{}/{}/messages/{id}", self.id, self.token)
    }
}

impl Discord {
    pub async fn post(
        &self,
        webhook: &Webhook,
        body: &Object,
        files: &[File],
    ) -> Result<WebhookMessage, DiscordError> {
        let id = webhook.id;
        let token = &webhook.token;
        let path = format!(
            "webhooks/{id}/{token}?wait=true{}",
            with_components(body, '&')
        );
        let request = Request::new(Method::Post, path).json(body)?;
        self.send(request.files(files)).await
    }

    /// Finds out where a webhook posts, or none when it's gone.
    pub async fn webhook_place(
        &self,
        webhook: &Webhook,
    ) -> Result<Option<WebhookPlace>, DiscordError> {
        let path = format!("webhooks/{}/{}", webhook.id, webhook.token);
        self.find(path).await
    }

    pub async fn webhook_message(
        &self,
        webhook: &Webhook,
        id: MessageId,
    ) -> Result<WebhookMessage, DiscordError> {
        self.send(Request::new(Method::Get, webhook.message(id)))
            .await
    }

    pub async fn edit_webhook_message(
        &self,
        webhook: &Webhook,
        id: MessageId,
        body: &Object,
        files: &[File],
    ) -> Result<WebhookMessage, DiscordError> {
        let path = webhook.message(id) + &with_components(body, '?');
        let request = Request::new(Method::Patch, path).json(body)?;
        self.send(request.files(files)).await
    }

    pub async fn delete_webhook_message(
        &self,
        webhook: &Webhook,
        id: MessageId,
    ) -> Result<(), DiscordError> {
        let request = Request::new(Method::Delete, webhook.message(id));
        self.send::<IgnoredAny>(request).await.map(drop)
    }
}

/// Asks Discord to keep a message's components, which it otherwise drops from webhooks.
fn with_components(body: &Object, separator: char) -> String {
    let components = body.get("components").and_then(Value::as_array);
    match components {
        Some(components) if !components.is_empty() => format!("{separator}with_components=true"),
        _ => String::new(),
    }
}

/// Shows a message only to whoever ran the command.
pub const EPHEMERAL: u64 = 1 << 6;

/// How an interaction can be answered.
#[derive(Clone, Copy)]
enum Callback {
    Reply = 4,
    DeferReply = 5,
    DeferUpdate = 6,
    Update = 7,
    Suggest = 8,
    Modal = 9,
}

impl Discord {
    /// Answers an interaction with a message.
    pub async fn reply(
        &self,
        interaction: &Interaction,
        body: &Object,
        files: &[File],
    ) -> Result<(), DiscordError> {
        self.answer(interaction, Callback::Reply, body, files).await
    }

    /// Says that a message will follow.
    pub async fn defer_reply(
        &self,
        interaction: &Interaction,
        is_ephemeral: bool,
    ) -> Result<(), DiscordError> {
        let body = if is_ephemeral {
            json!({ "flags": EPHEMERAL })
        } else {
            json!({})
        };
        self.answer(interaction, Callback::DeferReply, &body, &[])
            .await
    }

    /// Says that the message a button or menu is on may change later, or stay.
    pub async fn defer_update(&self, interaction: &Interaction) -> Result<(), DiscordError> {
        self.answer(interaction, Callback::DeferUpdate, &json!({}), &[])
            .await
    }

    /// Changes the message a button or menu is on.
    pub async fn update_message(
        &self,
        interaction: &Interaction,
        body: &Object,
    ) -> Result<(), DiscordError> {
        self.answer(interaction, Callback::Update, body, &[]).await
    }

    pub async fn show_modal(
        &self,
        interaction: &Interaction,
        modal: &Value,
    ) -> Result<(), DiscordError> {
        self.answer(interaction, Callback::Modal, modal, &[]).await
    }

    /// Suggests values for the option someone is typing.
    pub async fn suggest(
        &self,
        interaction: &Interaction,
        choices: &[Value],
    ) -> Result<(), DiscordError> {
        let body = json!({ "choices": choices });
        self.answer(interaction, Callback::Suggest, &body, &[])
            .await
    }

    /// Fills in the reply that was deferred, or replaces the one that was sent.
    pub async fn edit_reply(
        &self,
        interaction: &Interaction,
        body: &Object,
        files: &[File],
    ) -> Result<SentMessage, DiscordError> {
        let path = original(interaction);
        let request = Request::new(Method::Patch, path).json(body)?;
        self.send(request.files(files)).await
    }

    /// Changes one of an interaction's messages, after the interaction itself is gone.
    ///
    /// # Arguments
    ///
    /// * `message` - The message's ID, or `@original` for the first.
    pub async fn edit_with_token(
        &self,
        application_id: &str,
        token: &str,
        message: &str,
        body: &Object,
    ) -> Result<SentMessage, DiscordError> {
        let path = format!("webhooks/{application_id}/{token}/messages/{message}");
        self.send(Request::new(Method::Patch, path).json(body)?)
            .await
    }

    pub async fn delete_reply(&self, interaction: &Interaction) -> Result<(), DiscordError> {
        let request = Request::new(Method::Delete, original(interaction));
        self.send::<IgnoredAny>(request).await.map(drop)
    }

    /// Deletes a message that was sent after the reply.
    pub async fn delete_follow_up(
        &self,
        interaction: &Interaction,
        message_id: MessageId,
    ) -> Result<(), DiscordError> {
        let id = interaction.application_id;
        let token = interaction.token();
        let path = format!("webhooks/{id}/{token}/messages/{message_id}");
        let request = Request::new(Method::Delete, path);
        self.send::<IgnoredAny>(request).await.map(drop)
    }

    /// Sends another message after the reply.
    pub async fn follow_up(
        &self,
        interaction: &Interaction,
        body: &Object,
        files: &[File],
    ) -> Result<SentMessage, DiscordError> {
        let id = interaction.application_id;
        let token = interaction.token();
        let request = Request::new(Method::Post, format!("webhooks/{id}/{token}")).json(body)?;
        self.send(request.files(files)).await
    }

    async fn answer(
        &self,
        interaction: &Interaction,
        callback: Callback,
        data: &impl Serialize,
        files: &[File],
    ) -> Result<(), DiscordError> {
        #[derive(Serialize)]
        struct Answer<'a, Data> {
            #[serde(rename = "type")]
            kind: u8,
            data: &'a Data,
        }

        let id = interaction.id;
        let token = interaction.token();
        let answer = Answer {
            kind: callback as u8,
            data,
        };

        let path = format!("interactions/{id}/{token}/callback?with_response=false");
        let request = Request::new(Method::Post, path).json(&answer)?;
        self.send::<IgnoredAny>(request.files(files)).await?;
        interaction.mark_answered();

        Ok(())
    }
}

fn original(interaction: &Interaction) -> String {
    let id = interaction.application_id;
    let token = interaction.token();
    format!("webhooks/{id}/{token}/messages/@original")
}
