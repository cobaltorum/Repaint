use repaint_responses::Object;
use serde::{Deserialize, de::IgnoredAny};
use serde_json::Value;
use twilight_http_ratelimiting::Method;
use twilight_model::id::{
    Id,
    marker::{AttachmentMarker, WebhookMarker},
};

use super::{Discord, DiscordError, File, Request};
use crate::ids::{ChannelId, MessageId};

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
        let (id, token) = (webhook.id, &webhook.token);
        let path = format!(
            "webhooks/{id}/{token}?wait=true{}",
            with_components(body, '&')
        );
        let request = Request::new(Method::Post, path).json(body)?;
        self.send(request.files(files)).await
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
