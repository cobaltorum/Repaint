use std::sync::Arc;

use serde::Deserialize;

use crate::{
    cache::member::{Member, MemberPatch, User},
    discord::{Attachment, ReceivedMessage},
    ids::{ChannelId, GuildId, MessageId, created_at},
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
            replied: payload
                .referenced_message
                .filter(|replied| replied.channel_id == payload.channel_id),
        }))
    }

    /// Gets when it was sent, in milliseconds since 1970.
    pub fn sent_at(&self) -> i64 {
        created_at(self.id)
    }
}
