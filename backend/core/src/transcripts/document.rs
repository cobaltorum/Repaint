//! What a transcript holds, as the website reads it, and how it's encrypted.

use std::{collections::BTreeMap, io::Write};

use aes_gcm::{
    Aes256Gcm, KeyInit,
    aead::{Aead, Payload},
};
use base64::{Engine as _, prelude::BASE64_URL_SAFE_NO_PAD};
use flate2::{Compression, write::GzEncoder};
use repaint_text::length;
use serde::Serialize;
use serde_json::Value;
use twilight_model::id::{Id, marker::StickerMarker};

use super::TranscriptError;
use crate::{
    handling::Failure,
    ids::{ChannelId, GuildId, MessageId, UserId},
    messages::Message,
    variables::iso,
};

const MEGABYTE: usize = 1_048_576;

/// The largest a transcript can be before and after it's encrypted. The website has the same
/// limits, and those below.
const MAX_SIZE: usize = 16 * MEGABYTE;
const MAX_ENCRYPTED_SIZE: usize = 8 * MEGABYTE;

const MAX_CONTENT: usize = 16_000;
const MAX_ATTACHMENTS: usize = 32;
const MAX_EMBEDS: usize = 10;
const MAX_COMPONENTS: usize = 40;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Document {
    pub version: u8,
    pub id: String,
    pub title: String,
    pub guild_id: GuildId,
    pub guild_name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub channel_id: Option<ChannelId>,
    pub channel_name: String,
    pub channels: BTreeMap<ChannelId, String>,
    pub created_at: String,
    pub expires_at: Option<String>,
    pub authors: BTreeMap<UserId, Author>,
    pub mentions: BTreeMap<String, String>,
    pub messages: Vec<Snapshot>,
}

/// How an author looked when the transcript was made.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Author {
    pub id: UserId,
    pub name: String,
    pub username: String,
    pub avatar_url: Option<String>,
    pub color: Option<String>,
    pub bot: bool,
}

/// A message as it was.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Snapshot {
    pub id: MessageId,
    pub author_id: UserId,
    pub channel_id: ChannelId,
    pub created_at: String,
    pub content: String,
    pub reference_id: Option<MessageId>,
    /// Whether it's only here since another replies to it.
    pub context: bool,
    pub attachment_urls: Vec<String>,
    /// Repaint's own copy of each attachment, in the same order.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub media: Option<Vec<Option<SavedMedia>>>,
    pub embeds: Vec<Value>,
    pub components: Vec<Value>,
    pub sticker_id: Option<Id<StickerMarker>>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum SavedMedia {
    Id(String),
    Unsaved(&'static str),
}

/// An encrypted transcript, and the key that's only in its link.
pub struct Sealed {
    pub payload: Vec<u8>,
    pub key: String,
}

impl Snapshot {
    pub fn new(message: &Message, is_context: bool) -> Self {
        Self {
            id: message.id,
            author_id: message.author_id,
            channel_id: message.channel_id,
            created_at: iso(message.created_at),
            content: message.content.clone().unwrap_or_default(),
            reference_id: message.reference_id,
            context: is_context,
            attachment_urls: message.attachment_urls.clone(),
            media: None,
            embeds: message.embeds.clone(),
            components: message.components.clone(),
            sticker_id: message.sticker_id,
        }
    }

    /// Whether the website would take it.
    fn fits(&self) -> bool {
        length(&self.content) <= MAX_CONTENT
            && self.attachment_urls.len() <= MAX_ATTACHMENTS
            && self.embeds.len() <= MAX_EMBEDS
            && self.components.len() <= MAX_COMPONENTS
    }
}

impl Document {
    /// Compresses and encrypts it. The payload is a nonce of 12 bytes, what's encrypted, and a
    /// tag of 16 bytes.
    pub async fn encrypt(self) -> Result<Sealed, TranscriptError> {
        let sealing = tokio::task::spawn_blocking(move || self.seal());
        let stopped = |_| Failure::Other("encrypting a transcript stopped".to_owned());
        sealing.await.map_err(stopped)?
    }

    fn seal(&self) -> Result<Sealed, TranscriptError> {
        let failed = |why: String| TranscriptError::Failed(Failure::Other(why));
        if !self.messages.iter().all(Snapshot::fits) {
            return Err(failed("a message doesn't fit in a transcript".to_owned()));
        }
        let text = serde_json::to_vec(self).map_err(|error| failed(error.to_string()))?;
        if text.len() > MAX_SIZE {
            return Err(TranscriptError::Limit("it's too large".to_owned()));
        }
        let mut encoder = GzEncoder::new(Vec::new(), Compression::default());
        let compressed = encoder.write_all(&text).and_then(|()| encoder.finish());
        let compressed = compressed.map_err(|error| failed(error.to_string()))?;

        let (key, nonce) = (random::<32>()?, random::<12>()?);
        let cipher = Aes256Gcm::new(&key.into());
        let payload = Payload {
            msg: &compressed,
            aad: self.id.as_bytes(),
        };
        let encrypted = cipher.encrypt(&nonce.into(), payload);
        let encrypted = encrypted.map_err(|error| failed(error.to_string()))?;
        let payload = [&nonce[..], &encrypted].concat();
        if payload.len() > MAX_ENCRYPTED_SIZE {
            return Err(TranscriptError::Limit("it's too large".to_owned()));
        }
        Ok(Sealed {
            payload,
            key: BASE64_URL_SAFE_NO_PAD.encode(key),
        })
    }
}

/// Makes an ID that can't be guessed.
pub fn random_id() -> Result<String, Failure> {
    Ok(BASE64_URL_SAFE_NO_PAD.encode(random::<24>()?))
}

fn random<const SIZE: usize>() -> Result<[u8; SIZE], Failure> {
    let mut bytes = [0; SIZE];
    let filled = getrandom::fill(&mut bytes);
    filled.map_err(|error| Failure::Other(format!("no random numbers: {error}")))?;
    Ok(bytes)
}

/// Finds mentions, as what comes before the ID (`@`, `@!`, `@&` or `#`) and the ID.
pub fn mentions(text: &str) -> impl Iterator<Item = (&str, &str)> {
    text.split('<').skip(1).filter_map(|part| {
        let (mention, _) = part.split_once('>')?;
        let kind = ["@&", "@!", "@", "#"]
            .into_iter()
            .find(|kind| mention.starts_with(kind))?;
        let id = &mention[kind.len()..];
        let is_id = (17..=20).contains(&id.len()) && id.bytes().all(|byte| byte.is_ascii_digit());
        is_id.then_some((&mention[..kind.len()], id))
    })
}

#[cfg(test)]
mod tests {
    use std::io::Read;

    use super::*;

    #[test]
    fn finds_mentions() {
        let text = "<@123456789012345678> <<@&123456789012345679> <#1> <@!123456789012345670>";
        let found: Vec<_> = mentions(text).collect();
        assert_eq!(
            found,
            [
                ("@", "123456789012345678"),
                ("@&", "123456789012345679"),
                ("@!", "123456789012345670"),
            ]
        );
    }

    #[test]
    fn encrypts_so_only_the_link_opens_it() {
        let document = Document {
            version: 1,
            id: random_id().unwrap(),
            title: "Purge".to_owned(),
            guild_id: Id::new(1),
            guild_name: "Paints".to_owned(),
            channel_id: None,
            channel_name: "general".to_owned(),
            channels: BTreeMap::new(),
            created_at: "2026-01-01T00:00:00.000Z".to_owned(),
            expires_at: None,
            authors: BTreeMap::new(),
            mentions: BTreeMap::new(),
            messages: Vec::new(),
        };
        assert_eq!(document.id.len(), 32);
        let Ok(sealed) = document.seal() else {
            panic!("it wasn't encrypted");
        };

        let key: [u8; 32] = BASE64_URL_SAFE_NO_PAD
            .decode(&sealed.key)
            .unwrap()
            .try_into()
            .unwrap();
        let (nonce, encrypted) = sealed.payload.split_at(12);
        let nonce: [u8; 12] = nonce.try_into().unwrap();
        let open = |aad: &[u8]| {
            let payload = Payload {
                msg: encrypted,
                aad,
            };
            Aes256Gcm::new(&key.into()).decrypt(&nonce.into(), payload)
        };
        assert!(open(b"another").is_err());
        let compressed = open(document.id.as_bytes()).unwrap();
        let mut text = String::new();
        flate2::read::GzDecoder::new(&*compressed)
            .read_to_string(&mut text)
            .unwrap();
        assert_eq!(text, serde_json::to_string(&document).unwrap());
    }
}
