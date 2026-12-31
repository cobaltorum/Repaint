use std::{borrow::Cow, collections::HashSet, iter, sync::Arc};

use repaint_service::protocol::messages::message_text;
use serde::{Deserialize, de::IgnoredAny};
use twilight_model::id::{Id, marker::WebhookMarker};

use crate::{
    cache::{
        fields::or_default,
        member::{Member, MemberPatch, User},
    },
    discord::{Attachment, ReceivedMessage},
    ids::{ChannelId, GuildId, MessageId, RoleId, UserId, created_at},
    logging::message_url,
};

/// A message someone just sent in a server.
#[derive(Clone, Debug)]
pub struct IncomingMessage {
    pub id: MessageId,
    pub guild_id: GuildId,
    pub channel_id: ChannelId,
    pub author: Arc<User>,
    /// None for webhooks.
    pub member: Option<Arc<Member>>,
    pub content: Box<str>,
    pub attachments: Vec<Attachment>,
    /// The message it replies to, in the same channel.
    pub replied: Option<Box<ReceivedMessage>>,
    /// Set when a webhook sent it.
    pub webhook_id: Option<Id<WebhookMarker>>,
    pub mention_everyone: bool,
    /// Whether its author edited it. Discord also changes messages by itself, such as to add an
    /// embed.
    pub is_edited: bool,
    kind: u8,
    embed_count: usize,
    mentions: Vec<Mentioned>,
    mentioned_roles: Vec<RoleId>,
    /// What it forwards, which shows like its own content.
    forwarded: Vec<Forwarded>,
}

#[derive(Clone, Copy, Debug, Deserialize)]
struct Mentioned {
    id: UserId,
}

#[derive(Clone, Debug, Deserialize)]
struct Forwarded {
    message: ForwardedMessage,
}

#[derive(Clone, Debug, Deserialize)]
struct ForwardedMessage {
    #[serde(default, deserialize_with = "or_default")]
    content: Box<str>,
    #[serde(default, deserialize_with = "or_default")]
    attachments: Vec<Attachment>,
    #[serde(default, deserialize_with = "or_default")]
    embeds: Vec<IgnoredAny>,
    #[serde(default, deserialize_with = "or_default")]
    mentions: Vec<Mentioned>,
    #[serde(default, deserialize_with = "or_default")]
    mention_roles: Vec<RoleId>,
}

#[derive(Deserialize)]
struct Payload {
    id: MessageId,
    guild_id: Option<GuildId>,
    channel_id: ChannelId,
    author: User,
    member: Option<MemberPatch>,
    #[serde(default)]
    content: Box<str>,
    #[serde(default)]
    attachments: Vec<Attachment>,
    /// Forwards leave it out.
    referenced_message: Option<Box<ReceivedMessage>>,
    #[serde(rename = "type", default)]
    kind: u8,
    webhook_id: Option<Id<WebhookMarker>>,
    edited_timestamp: Option<IgnoredAny>,
    #[serde(default)]
    mention_everyone: bool,
    #[serde(default, deserialize_with = "or_default")]
    embeds: Vec<IgnoredAny>,
    #[serde(default, deserialize_with = "or_default")]
    mentions: Vec<Mentioned>,
    #[serde(default, deserialize_with = "or_default")]
    mention_roles: Vec<RoleId>,
    #[serde(default, deserialize_with = "or_default")]
    message_snapshots: Vec<Forwarded>,
}

impl IncomingMessage {
    /// Reads what Discord sent, or none when it's not in a server.
    pub fn read(data: &str) -> Result<Option<Self>, serde_json::Error> {
        let payload: Payload = serde_json::from_str(data)?;
        let Some(guild_id) = payload.guild_id else {
            return Ok(None);
        };
        let author = Arc::new(payload.author);
        let member = payload.member;
        let member = member.map(|member| Arc::new(member.apply(None, Arc::clone(&author))));

        Ok(Some(Self {
            id: payload.id,
            guild_id,
            channel_id: payload.channel_id,
            author,
            member,
            content: payload.content,
            attachments: payload.attachments,
            webhook_id: payload.webhook_id,
            mention_everyone: payload.mention_everyone,
            is_edited: payload.edited_timestamp.is_some(),
            kind: payload.kind,
            embed_count: payload.embeds.len(),
            mentions: payload.mentions,
            mentioned_roles: payload.mention_roles,
            forwarded: payload.message_snapshots,
            replied: payload
                .referenced_message
                .filter(|replied| replied.channel_id == payload.channel_id),
        }))
    }

    /// Whether someone wrote it, or replied with it. The rest are Discord's own.
    pub fn is_ordinary(&self) -> bool {
        matches!(self.kind, 0 | 19)
    }

    pub fn url(&self) -> String {
        message_url(self.guild_id, self.channel_id, self.id)
    }

    /// Gets its text, with that of what it forwards on lines of their own.
    pub fn full_text(&self) -> Cow<'_, str> {
        if self.forwarded.is_empty() {
            return Cow::Borrowed(&self.content);
        }
        let forwarded = self.forwarded.iter();
        let forwarded = forwarded.map(|forwarded| &*forwarded.message.content);
        let texts = iter::once(&*self.content).chain(forwarded);
        let texts: Vec<_> = texts.filter(|text| !text.is_empty()).collect();
        Cow::Owned(texts.join("\n"))
    }

    /// Gets who it mentions, once each.
    pub fn mentions(&self) -> HashSet<UserId> {
        let forwarded = self.forwarded.iter();
        let forwarded = forwarded.flat_map(|forwarded| &forwarded.message.mentions);
        let mentions = self.mentions.iter().chain(forwarded);
        mentions.map(|user| user.id).collect()
    }

    /// Gets the roles it mentions, once each.
    pub fn mentioned_roles(&self) -> HashSet<RoleId> {
        let forwarded = self.forwarded.iter();
        let forwarded = forwarded.flat_map(|forwarded| &forwarded.message.mention_roles);
        self.mentioned_roles
            .iter()
            .chain(forwarded)
            .copied()
            .collect()
    }

    /// Gets its files, then those of what it forwards.
    pub fn all_attachments(&self) -> impl Iterator<Item = &Attachment> {
        let forwarded = self.forwarded.iter();
        let forwarded = forwarded.flat_map(|forwarded| &forwarded.message.attachments);
        self.attachments.iter().chain(forwarded)
    }

    /// Gets its text the way it's shown and stored, where forwarded text is labelled.
    pub fn labelled_text(&self) -> Option<String> {
        let forwarded = self.forwarded.iter();
        let forwarded = forwarded.map(|forwarded| &*forwarded.message.content);
        message_text(Some(&self.content), forwarded)
    }

    pub fn embed_count(&self) -> usize {
        let forwarded = self.forwarded.iter();
        let forwarded = forwarded.map(|forwarded| forwarded.message.embeds.len());
        self.embed_count + forwarded.sum::<usize>()
    }

    /// Gets when it was sent, in milliseconds since 1970.
    pub fn sent_at(&self) -> i64 {
        created_at(self.id)
    }
}
