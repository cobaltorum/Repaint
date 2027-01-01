//! Copies of messages that are kept once the messages themselves are gone. They're encrypted
//! with a key that's only in their links, so nobody else can read them, Repaint included.

use std::{
    collections::{BTreeMap, HashMap, HashSet},
    future::Future,
    io::Write,
    sync::{Arc, Mutex, PoisonError},
    time::Duration,
};

use aes_gcm::{
    Aes256Gcm, KeyInit,
    aead::{Aead, Payload},
};
use base64::{Engine as _, prelude::BASE64_URL_SAFE_NO_PAD};
use diesel_async::AsyncConnection;
use flate2::{Compression, write::GzEncoder};
use futures_util::{StreamExt, stream};
use jiff::{Timestamp, ToSpan};
use queries::{NewMedia, Which};
use repaint_config::tiers::{Limit, StorageKind, Tier};
use repaint_database::tables::UsageKind;
use repaint_service::{
    environment,
    storage::{R2, StoredFile, buffer_key, media_key},
    warning,
};
use repaint_text::length;
use reqwest::Url;
use serde::Serialize;
use serde_json::Value;
use tokio::{
    sync::Semaphore,
    time::{self, Instant, timeout_at},
};
use twilight_model::id::{Id, marker::StickerMarker};

use crate::{
    app::App,
    lib::{
        error_log::{Problem, Report},
        handling::{Failure, Place},
        media::{self, CleanupPlan},
        messages::Message,
        settings::GuildSettings,
        utils::{ChannelId, GuildId, MessageId, UserId},
        variables::iso,
    },
};

/// The most messages one transcript can be made of, not counting those they reply to.
const MAX_MESSAGES: usize = 500;

/// How many are made at once. More are refused, since each is held in memory.
const MAX_AT_ONCE: usize = 4;

/// The most authors and channels Discord is asked about, and for how long.
const MAX_FETCHED_AUTHORS: usize = 64;
const MAX_FETCHED_CHANNELS: usize = 16;
const FETCH_TIMEOUT: Duration = Duration::from_secs(5);

/// Where transcripts are shown and their media is kept.
pub struct Transcripts {
    /// The website, or none when transcripts are off.
    origin: Option<Url>,
    pub r2: Option<R2>,
    room: Semaphore,
    /// Servers whose storage is known to be full, so they're told once.
    full: Mutex<HashSet<(GuildId, StorageKind)>>,
    /// Servers whose cleanup is running.
    cleaning: Mutex<HashSet<(GuildId, StorageKind)>>,
}

/// What a transcript is made of.
pub struct NewTranscript<'a> {
    /// The channel all messages are from, or none when they're from several.
    pub channel_id: Option<ChannelId>,
    pub title: &'a str,
    pub messages: &'a [Message],
    /// Whether the messages they reply to are added.
    pub has_replied: bool,
}

/// Why a transcript wasn't made.
pub enum TranscriptError {
    /// There's too much to put in one, or too many are being made.
    Limit(String),
    Failed(Failure),
}

impl<Error: Into<Failure>> From<Error> for TranscriptError {
    fn from(error: Error) -> Self {
        Self::Failed(error.into())
    }
}

impl Transcripts {
    pub fn new(origin: Option<Url>, r2: Option<R2>) -> Self {
        Self {
            origin,
            r2,
            room: Semaphore::new(MAX_AT_ONCE),
            full: Mutex::default(),
            cleaning: Mutex::default(),
        }
    }

    /// Reads where transcripts go from the environment.
    pub fn from_environment() -> Result<Self, String> {
        let origin = environment::text("TRANSCRIPTS_ORIGIN");
        let origin = origin.map(|text| {
            let url = Url::parse(&text).ok();
            let url = url.filter(|url| matches!(url.scheme(), "http" | "https"));
            url.ok_or("TRANSCRIPTS_ORIGIN must be a web address, such as https://paint.blue.")
        });
        Ok(Self::new(origin.transpose()?, R2::from_environment()?))
    }
}

impl App {
    /// Makes a transcript, and reports it when that fails.
    ///
    /// # Arguments
    ///
    /// * `operation` - What it's for, for error reports.
    ///
    /// # Returns
    ///
    /// Its link, or none when the server has no transcripts. An error means that it failed.
    pub async fn transcript(
        self: &Arc<Self>,
        settings: &Arc<GuildSettings>,
        new: NewTranscript<'_>,
        operation: &str,
    ) -> Result<Option<String>, ()> {
        let channel_id = new.channel_id;
        match self.create_transcript(settings, new).await {
            Ok(url) => Ok(url),
            Err(TranscriptError::Limit(_)) => {
                self.errors.record(Report {
                    channel_id,
                    ..Report::new(settings.id, Problem::TranscriptLimit, operation)
                });
                Err(())
            }
            Err(TranscriptError::Failed(failure)) => {
                let place = Place {
                    guild_id: Some(settings.id),
                    channel_id,
                    ..Place::default()
                };
                self.report(&failure, operation, place);
                Err(())
            }
        }
    }

    /// Makes a transcript and gets its link, or none when the server has them off or is out of
    /// storage.
    pub async fn create_transcript(
        self: &Arc<Self>,
        settings: &Arc<GuildSettings>,
        new: NewTranscript<'_>,
    ) -> Result<Option<String>, TranscriptError> {
        let Some(origin) = &self.transcripts.origin else {
            return Ok(None);
        };
        if !settings.data.transcripts.enabled || new.messages.is_empty() {
            return Ok(None);
        }
        let limit = |message: &str| TranscriptError::Limit(message.to_owned());
        let room = self.transcripts.room.try_acquire();
        let _room = room.map_err(|_| limit("too many transcripts are being made"))?;
        if new.messages.len() > MAX_MESSAGES {
            return Err(limit("there are too many messages"));
        }

        let guild_id = settings.id;
        let (mut snapshots, channels) = self.collect(guild_id, &new).await?;
        let used = self.read_usage(settings, StorageKind::Transcripts).await?;
        if settings.is_storage_full(StorageKind::Transcripts, used) {
            self.mark_full(guild_id, StorageKind::Transcripts);
            return Ok(None);
        }
        let authors = self.describe_authors(guild_id, &snapshots).await;
        let mentions = self.name_mentions(guild_id, &snapshots, &authors);
        let media = self.plan_media(settings, &mut snapshots).await?;
        let names = self.name_channels(guild_id, &channels).await;

        let id = random_id()?;
        let now = Timestamp::now();
        let days = settings.data.transcripts.retention_days.unwrap_or(i64::MAX);
        let days = settings.clamp(Limit::TranscriptRetentionDays, days);
        let expires_at = days
            .checked_mul(86_400_000)
            .and_then(|age| now.checked_add(age.milliseconds()).ok());
        let guild = self.cache.guild(guild_id);
        let document = Document {
            version: 1,
            id: id.clone(),
            title: new.title.to_owned(),
            guild_id,
            guild_name: guild.map_or_else(|| guild_id.to_string(), |guild| guild.name.to_string()),
            channel_id: new.channel_id,
            channel_name: match &*channels {
                [channel] => names[channel].clone(),
                _ => format!("{} channels", channels.len()),
            },
            channels: names,
            created_at: iso(now),
            expires_at: expires_at.map(iso),
            authors,
            mentions,
            messages: snapshots,
        };
        let sealed = document.encrypt().await?;

        let size = sealed.payload.len() as i64;
        if used + size > settings.storage_quota(StorageKind::Transcripts) {
            self.mark_full(guild_id, StorageKind::Transcripts);
            return Ok(None);
        }
        let mut connection = self.database.get().await?;
        connection
            .transaction(async |connection| {
                let payload = &sealed.payload;
                queries::store(connection, guild_id, &id, payload, now, expires_at).await?;
                let server = guild_id.to_string();
                let kind = UsageKind::Transcripts;
                media::queries::add_usage(connection, &server, kind, size).await?;
                queries::refer(connection, &id, &media.existing).await
            })
            .await
            .map_err(|error: diesel::result::Error| Failure::from(error))?;
        drop(connection);

        // Copying waits for R2, so the link doesn't. The website shows each file once it's there.
        if !media.pending.is_empty() {
            let (app, settings, id) = (Arc::clone(self), Arc::clone(settings), id.clone());
            self.tasks.spawn(async move {
                let saved = app.save_media(&settings, &id, media.pending);
                if let Err(failure) = saved.await {
                    let place = Place {
                        guild_id: Some(settings.id),
                        ..Place::default()
                    };
                    app.report(&failure, "Could not save a transcript's media.", place);
                }
            });
        }
        let url = origin.join(&format!("/t/{id}#{}", sealed.key));
        let url = url.map_err(|error| Failure::Other(format!("its link is broken: {error}")))?;
        Ok(Some(url.into()))
    }

    /// Puts messages in order, with those they reply to. Each channel's stay together, and the
    /// channel with the oldest message comes first.
    async fn collect(
        &self,
        guild_id: GuildId,
        new: &NewTranscript<'_>,
    ) -> Result<(Vec<Snapshot>, Vec<ChannelId>), Failure> {
        let is_foreign = |message: &Message| {
            message.guild_id != guild_id
                || new.channel_id.is_some_and(|id| id != message.channel_id)
        };
        if new.messages.iter().any(is_foreign) {
            let message = "a transcript can't have messages from another server or channel";
            return Err(Failure::Other(message.to_owned()));
        }
        let mut messages: HashMap<_, &Message> = new
            .messages
            .iter()
            .map(|message| (message.id, message))
            .collect();
        let selected: HashSet<_> = messages.keys().copied().collect();

        let replied = new
            .messages
            .iter()
            .filter_map(|message| message.reference_id);
        let replied: Vec<_> = replied
            .filter(|id| new.has_replied && !selected.contains(id))
            .collect();
        let replied = if replied.is_empty() {
            Vec::new()
        } else {
            self.messages.get_many(guild_id, &replied).await?
        };
        // Only from the same channels, so nothing shows a channel it wasn't made from.
        let own: HashSet<_> = new
            .messages
            .iter()
            .map(|message| message.channel_id)
            .collect();
        for message in replied
            .iter()
            .filter(|message| own.contains(&message.channel_id))
        {
            messages.insert(message.id, message);
        }

        let mut messages: Vec<_> = messages.into_values().collect();
        messages.sort_by_key(|message| (message.created_at, message.id));
        let mut channels = Vec::new();
        for message in &messages {
            if !channels.contains(&message.channel_id) {
                channels.push(message.channel_id);
            }
        }
        messages.sort_by_key(|message| channels.iter().position(|id| *id == message.channel_id));
        let snapshots = messages
            .into_iter()
            .map(|message| Snapshot::new(message, !selected.contains(&message.id)))
            .collect();
        Ok((snapshots, channels))
    }

    async fn describe_authors(
        &self,
        guild_id: GuildId,
        snapshots: &[Snapshot],
    ) -> BTreeMap<UserId, Author> {
        let mut ids: Vec<_> = Vec::new();
        for snapshot in snapshots {
            if !ids.contains(&snapshot.author_id) {
                ids.push(snapshot.author_id);
            }
        }
        let deadline = time::Instant::now() + FETCH_TIMEOUT;
        let describe = |(index, id): (usize, UserId)| async move {
            let member = self.cache.member(guild_id, id);
            let known = member.as_ref().map(|member| Arc::clone(&member.user));
            let mut user = known.or_else(|| self.cache.user(id));
            if user.is_none() && index < MAX_FETCHED_AUTHORS {
                let found = time::timeout_at(deadline, self.discord.user(id)).await;
                user = found.ok().and_then(Result::ok).flatten();
            }
            let name = match (&member, &user) {
                (Some(member), _) => member.display_name().to_owned(),
                (None, Some(user)) => user.display_name().to_owned(),
                (None, None) => format!("Unknown user ({id})"),
            };
            let color = member.as_ref().and_then(|member| {
                let roles = member.roles.iter();
                let roles = roles.filter_map(|id| self.cache.role(guild_id, *id));
                let colored = roles.filter(|role| role.colors.primary != 0);
                let highest =
                    colored.max_by_key(|role| (role.position, std::cmp::Reverse(role.id)));
                highest.map(|role| format!("#{:06X}", role.colors.primary))
            });
            let author = Author {
                id,
                name,
                username: user
                    .as_ref()
                    .map_or_else(|| id.to_string(), |user| user.username.to_string()),
                avatar_url: match (&member, &user) {
                    (Some(member), _) => Some(media::member_avatar(guild_id, member)),
                    (None, user) => user.as_ref().map(|user| media::avatar(user)),
                },
                color,
                bot: user.is_some_and(|user| user.bot),
            };
            (id, author)
        };
        stream::iter(ids.into_iter().enumerate())
            .map(describe)
            .buffer_unordered(4)
            .collect()
            .await
    }

    /// Names everyone and everything the messages mention, as far as Repaint knows them.
    fn name_mentions(
        &self,
        guild_id: GuildId,
        snapshots: &[Snapshot],
        authors: &BTreeMap<UserId, Author>,
    ) -> BTreeMap<String, String> {
        let text = serde_json::to_string(snapshots).unwrap_or_default();
        let mut names = BTreeMap::new();
        for (kind, digits) in mentions(&text) {
            let Ok(id) = digits.parse::<UserId>() else {
                continue;
            };
            let place = match kind {
                "#" => self.cache.channel(guild_id, id.cast()).map(|channel| {
                    let name = channel.name.as_deref().filter(|_| !channel.is_hidden());
                    name.unwrap_or(digits).to_owned()
                }),
                "@&" => {
                    let role = self.cache.role(guild_id, id.cast());
                    role.map(|role| role.name.to_string())
                }
                _ => None,
            };
            let person = || {
                let author = authors.get(&id).map(|author| author.name.clone());
                let member = || self.cache.member(guild_id, id);
                let user = || self.cache.user(id);
                author
                    .or_else(|| member().map(|member| member.display_name().to_owned()))
                    .or_else(|| user().map(|user| user.display_name().to_owned()))
            };
            let name = place.or_else(person);
            names.insert(digits.to_owned(), name.unwrap_or_else(|| digits.to_owned()));
        }
        names
    }

    async fn name_channels(
        &self,
        guild_id: GuildId,
        ids: &[ChannelId],
    ) -> BTreeMap<ChannelId, String> {
        let deadline = time::Instant::now() + FETCH_TIMEOUT;
        let mut names = BTreeMap::new();
        let mut fetched = 0;
        for id in ids {
            let mut channel = self.cache.channel(guild_id, *id);
            if channel.is_none() && fetched < MAX_FETCHED_CHANNELS {
                fetched += 1;
                let found = time::timeout_at(deadline, self.discord.channel(guild_id, *id)).await;
                channel = found.ok().and_then(Result::ok).flatten();
            }
            let channel = channel.filter(|channel| !channel.is_hidden());
            let name = channel.and_then(|channel| channel.name.as_deref().map(str::to_owned));
            names.insert(*id, name.unwrap_or_else(|| id.to_string()));
        }
        names
    }
}

// What a transcript holds, as the website reads it, and how it's encrypted.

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

// Attachments that transcripts keep. The media service buffers every attachment for a day, and
// those that a transcript shows are copied from there.

/// How many files are copied at once.
const AT_ONCE: usize = 8;

/// How long copying one transcript's files may take.
const TIMEOUT: Duration = Duration::from_secs(60);

/// What becomes of a transcript's attachments.
#[derive(Default)]
pub struct MediaPlan {
    /// Files that an earlier transcript already keeps.
    pub existing: Vec<String>,
    /// The IDs of attachments that still have to be copied.
    pub pending: Vec<String>,
}

/// Names a kept file. The website asks for it by this.
fn media_id(guild_id: GuildId, attachment_id: &str) -> String {
    format!("{guild_id}:{attachment_id}")
}

/// Reads an attachment's ID from its address.
fn attachment_id(url: &str) -> Option<&str> {
    let rest = url.strip_prefix("https://")?;
    let (host, path) = rest.split_once('/')?;
    let hosts = [
        "cdn.discordapp.com",
        "cdn.discordapp.net",
        "media.discordapp.com",
        "media.discordapp.net",
    ];
    let path = path.strip_prefix("ephemeral-").unwrap_or(path);
    let mut parts = path.strip_prefix("attachments/")?.split('/');
    let (channel, id) = (parts.next()?, parts.next()?);
    let is_id = |text: &str| {
        (17..=20).contains(&text.len()) && text.bytes().all(|byte| byte.is_ascii_digit())
    };
    let has_name = parts.next().is_some();
    (hosts.contains(&host) && is_id(channel) && is_id(id) && has_name).then_some(id)
}

impl App {
    /// Decides which attachments are kept, and notes that in the messages.
    async fn plan_media(
        self: &Arc<Self>,
        settings: &Arc<GuildSettings>,
        snapshots: &mut [Snapshot],
    ) -> Result<MediaPlan, Failure> {
        let ids: Vec<_> = snapshots
            .iter()
            .flat_map(|snapshot| &snapshot.attachment_urls)
            .filter_map(|url| Some(media_id(settings.id, attachment_id(url)?)))
            .collect();
        if self.transcripts.r2.is_none() || ids.is_empty() {
            return Ok(MediaPlan::default());
        }

        let mut connection = self.database.get().await?;
        let existing = queries::existing_media(&mut connection, &ids).await?;
        drop(connection);
        let existing: HashSet<_> = existing.into_iter().collect();
        let used = self.read_usage(settings, StorageKind::Media).await?;
        let is_full = settings.is_storage_full(StorageKind::Media, used);

        let mut plan = MediaPlan::default();
        for snapshot in snapshots {
            let mut decide = |url: &String| {
                let attachment = attachment_id(url)?;
                let id = media_id(settings.id, attachment);
                if existing.contains(&id) {
                    if !plan.existing.contains(&id) {
                        plan.existing.push(id.clone());
                    }
                } else if is_full {
                    return Some(SavedMedia::Unsaved("storage_full"));
                } else if !plan.pending.iter().any(|known| known == attachment) {
                    plan.pending.push(attachment.to_owned());
                }
                Some(SavedMedia::Id(id))
            };
            let media: Vec<_> = snapshot.attachment_urls.iter().map(&mut decide).collect();
            snapshot.media = media.iter().any(Option::is_some).then_some(media);
        }
        if is_full && ids.iter().any(|id| !existing.contains(id)) {
            self.mark_full(settings.id, StorageKind::Media);
        }
        Ok(plan)
    }

    /// Copies buffered attachments to where they're kept, for as long as the server has room.
    async fn save_media(
        &self,
        settings: &GuildSettings,
        transcript_id: &str,
        attachments: Vec<String>,
    ) -> Result<(), Failure> {
        let Some(r2) = &self.transcripts.r2 else {
            return Ok(());
        };
        let guild_id = settings.id;
        let deadline = Instant::now() + TIMEOUT;
        let found = each(&attachments, deadline, async |id: String| {
            // Files that were too big or that nobody buffered aren't there.
            let file = r2.head(&buffer_key(guild_id, &id)).await.ok().flatten()?;
            Some((id, file))
        });
        let found: HashMap<_, _> = found.await.into_iter().collect();

        // In the transcript's order, so its first files are the ones that fit.
        let mut connection = self.database.get().await?;
        let mut used = media::queries::usage(&mut connection, guild_id, UsageKind::Media).await?;
        drop(connection);
        let quota = settings.storage_quota(StorageKind::Media);
        let mut admitted = Vec::new();
        let mut is_full = false;
        for id in attachments {
            let Some(file) = found.get(&id) else { continue };
            if used + file.size > quota {
                is_full = true;
            } else {
                used += file.size;
                admitted.push(id);
            }
        }
        if is_full {
            self.mark_full(guild_id, StorageKind::Media);
        }

        let copied = each(&admitted, deadline, async |id: String| {
            let key = media_key(guild_id, &id);
            if let Err(error) = r2.copy(&buffer_key(guild_id, &id), &key).await {
                warning!("Couldn't save a transcript's attachment in server {guild_id}: {error}.");
                return None;
            }
            let file: &StoredFile = found.get(&id)?;
            Some(NewMedia {
                id: media_id(guild_id, &id),
                guild_id: guild_id.to_string(),
                r2_key: key,
                size: file.size,
                content_type: file.content_type.clone(),
                original_size: file.original_size.map(|size| size as i64),
                kept_seconds: file.kept_seconds,
                duration_seconds: file.duration_seconds,
            })
        });
        let copied = copied.await;
        if copied.is_empty() {
            return Ok(());
        }

        let ids: Vec<_> = copied.iter().map(|media| media.id.clone()).collect();
        let saved = async {
            let mut connection = self.database.get().await?;
            let saved = connection.transaction(async |connection| {
                let added = queries::store_media(connection, &copied).await?;
                let server = guild_id.to_string();
                let kind = UsageKind::Media;
                media::queries::add_usage(connection, &server, kind, added).await?;
                queries::refer(connection, transcript_id, &ids).await
            });
            saved
                .await
                .map_err(|error: diesel::result::Error| Failure::from(error))
        };
        let result: Result<(), Failure> = saved.await;
        if result.is_err() {
            // The transcript may be deleted by now. Copies that nothing knows of have to go.
            let mut connection = self.database.get().await?;
            let known = queries::existing_media(&mut connection, &ids).await?;
            let unknown = copied.iter().filter(|media| !known.contains(&media.id));
            let keys: Vec<_> = unknown.map(|media| media.r2_key.clone()).collect();
            if let Err(error) = r2.delete(&keys).await {
                warning!("Couldn't remove a transcript's unsaved attachments: {error}.");
            }
        }
        result
    }

    /// Notes that a server can't store more, and tells it once.
    fn mark_full(&self, guild_id: GuildId, kind: StorageKind) {
        let full = self.transcripts.full.lock();
        let is_new = full
            .unwrap_or_else(PoisonError::into_inner)
            .insert((guild_id, kind));
        if is_new {
            self.report_full_storage(guild_id, kind);
        }
    }
}

/// Does something with several items at once, until the deadline.
async fn each<Done, Work: Future<Output = Option<Done>>>(
    items: &[String],
    deadline: Instant,
    work: impl Fn(String) -> Work,
) -> Vec<Done> {
    let working = stream::iter(items.iter().cloned())
        .map(|item| {
            let work = work(item);
            async move { timeout_at(deadline, work).await.ok().flatten() }
        })
        .buffer_unordered(AT_ONCE);
    working.filter_map(async |done| done).collect().await
}

// Deletes transcripts and their media once they expire, or when a server's rules want room.

/// How many are deleted at once, when they expired and when a rule makes room.
const BATCH: i64 = 1_000;
const RULE_BATCH: i64 = 100;

const KINDS: [StorageKind; 2] = [StorageKind::Transcripts, StorageKind::Media];

fn counted(kind: StorageKind) -> UsageKind {
    match kind {
        StorageKind::Media => UsageKind::Media,
        _ => UsageKind::Transcripts,
    }
}

/// Deletes what expired and what nothing uses, then runs the rules that are due.
pub async fn clean_up(app: &Arc<App>) -> Result<(), Failure> {
    let now = Timestamp::now();
    while app.delete_transcripts(Which::Expired(now), BATCH).await? == BATCH as usize {}
    loop {
        let mut connection = app.database.get().await?;
        // Newer ones may be about to be used.
        let unused = queries::unused_media(&mut connection, now - 1.hour(), BATCH).await?;
        drop(connection);
        let count = unused.len();
        app.delete_media(unused).await?;
        if count < BATCH as usize {
            break;
        }
    }

    for kind in KINDS {
        // A rule starts at half full at the earliest, so less than that needs no look.
        let quotas = Tier::ALL.map(|tier| kind.quota().on(tier));
        let least = quotas.into_iter().min().unwrap_or_default() / 2;
        let mut connection = app.database.get().await?;
        let guilds = media::queries::guilds_above(&mut connection, counted(kind), least).await?;
        drop(connection);
        for guild_id in guilds.iter().filter_map(|id| id.parse().ok()) {
            if app.cache.guild(guild_id).is_none() {
                continue;
            }
            if let Err(failure) = app.run_due_rule(guild_id, kind).await {
                let place = Place {
                    guild_id: Some(guild_id),
                    ..Place::default()
                };
                app.report(
                    &failure,
                    "Could not run a transcript storage cleanup.",
                    place,
                );
            }
        }
        app.forget_full(kind).await?;
    }
    Ok(())
}

impl App {
    /// Gets how much a server stores, and starts its cleanup rule if that's due.
    async fn read_usage(
        self: &Arc<Self>,
        settings: &Arc<GuildSettings>,
        kind: StorageKind,
    ) -> Result<i64, Failure> {
        let used = self.usage(settings.id, kind).await?;
        if let Some(plan) = self.start_cleanup(settings, kind, used) {
            let (app, guild_id) = (Arc::clone(self), settings.id);
            self.tasks.spawn(async move {
                if let Err(failure) = app.run_rule(guild_id, kind, plan, used).await {
                    let place = Place {
                        guild_id: Some(guild_id),
                        ..Place::default()
                    };
                    app.report(&failure, "Could not run a storage cleanup rule.", place);
                }
            });
        }
        Ok(used)
    }

    async fn usage(&self, guild_id: GuildId, kind: StorageKind) -> Result<i64, Failure> {
        let mut connection = self.database.get().await?;
        Ok(media::queries::usage(&mut connection, guild_id, counted(kind)).await?)
    }

    fn start_cleanup(
        &self,
        settings: &GuildSettings,
        kind: StorageKind,
        used: i64,
    ) -> Option<CleanupPlan> {
        let plan = self.cleanup_rules.plan(settings, kind, used)?;
        let cleaning = self.transcripts.cleaning.lock();
        let is_first = cleaning
            .unwrap_or_else(PoisonError::into_inner)
            .insert((settings.id, kind));
        is_first.then_some(plan)
    }

    async fn run_due_rule(&self, guild_id: GuildId, kind: StorageKind) -> Result<(), Failure> {
        let settings = self.settings.guild(guild_id).await?;
        let used = self.usage(guild_id, kind).await?;
        if let Some(plan) = self.start_cleanup(&settings, kind, used) {
            self.run_rule(guild_id, kind, plan, used).await?;
        }
        Ok(())
    }

    /// Deletes the oldest first, until enough is free.
    async fn run_rule(
        &self,
        guild_id: GuildId,
        kind: StorageKind,
        plan: CleanupPlan,
        used: i64,
    ) -> Result<(), Failure> {
        let done = async {
            let mut left = used;
            let mut cutoffs = vec![plan.created_before];
            if plan.created_before.is_some() && plan.takes_newer {
                cutoffs.push(None);
            }
            for cutoff in cutoffs {
                while left > plan.target {
                    let count = if kind == StorageKind::Media {
                        let mut connection = self.database.get().await?;
                        let oldest =
                            queries::oldest_media(&mut connection, guild_id, cutoff, RULE_BATCH);
                        let oldest = oldest.await?;
                        drop(connection);
                        self.delete_media(oldest).await?
                    } else {
                        let oldest = Which::Oldest(guild_id, cutoff);
                        self.delete_transcripts(oldest, RULE_BATCH).await?
                    };
                    if count == 0 {
                        break;
                    }
                    left = self.usage(guild_id, kind).await?;
                }
            }
            Ok(left)
        };
        let done: Result<i64, Failure> = done.await;
        let cleaning = self.transcripts.cleaning.lock();
        cleaning
            .unwrap_or_else(PoisonError::into_inner)
            .remove(&(guild_id, kind));
        self.cleanup_rules
            .finish(guild_id, kind, done?, plan.target);
        Ok(())
    }

    async fn delete_transcripts(&self, which: Which, limit: i64) -> Result<usize, Failure> {
        let mut connection = self.database.get().await?;
        let deleted = connection.transaction(async |connection| {
            let deleted = queries::delete(connection, which, limit).await?;
            for (guild_id, size) in &deleted {
                let (kind, size) = (UsageKind::Transcripts, -i64::from(*size));
                media::queries::add_usage(connection, guild_id, kind, size).await?;
            }
            Ok(deleted.len())
        });
        deleted
            .await
            .map_err(|error: diesel::result::Error| Failure::from(error))
    }

    /// Deletes files, first from R2, so none is left there that nothing knows of.
    async fn delete_media(&self, media: Vec<(String, String)>) -> Result<usize, Failure> {
        if media.is_empty() {
            return Ok(0);
        }
        let (ids, keys): (Vec<_>, Vec<_>) = media.into_iter().unzip();
        if let Some(r2) = &self.transcripts.r2 {
            r2.delete(&keys).await.map_err(Failure::Other)?;
        }
        let mut connection = self.database.get().await?;
        let deleted = connection.transaction(async |connection| {
            let deleted = queries::delete_media(connection, &ids).await?;
            for (guild_id, size) in &deleted {
                let kind = UsageKind::Media;
                media::queries::add_usage(connection, guild_id, kind, -size).await?;
            }
            Ok(deleted.len())
        });
        deleted
            .await
            .map_err(|error: diesel::result::Error| Failure::from(error))
    }

    /// Forgets which servers were full once they have room, so they're told the next time.
    async fn forget_full(&self, kind: StorageKind) -> Result<(), Failure> {
        let full = || {
            let full = self.transcripts.full.lock();
            full.unwrap_or_else(PoisonError::into_inner)
        };
        let known: Vec<_> = full().iter().copied().collect();
        for (guild_id, _) in known.into_iter().filter(|(_, known)| *known == kind) {
            let used = self.usage(guild_id, kind).await?;
            let settings = self.settings.guild(guild_id).await;
            if !settings.is_ok_and(|settings| settings.is_storage_full(kind, used)) {
                full().remove(&(guild_id, kind));
            }
        }
        Ok(())
    }
}

mod queries {
    use diesel::{
        ExpressionMethods, Insertable, QueryDsl, QueryResult,
        dsl::{exists, not},
    };
    use diesel_async::{AsyncPgConnection, RunQueryDsl};
    use jiff::Timestamp;
    use repaint_database::tables::{transcript, transcript_media, transcript_media_reference};

    use crate::lib::utils::GuildId;

    /// A file that transcripts keep.
    #[derive(Insertable)]
    #[diesel(table_name = transcript_media)]
    pub struct NewMedia {
        pub id: String,
        pub guild_id: String,
        pub r2_key: String,
        pub size: i64,
        pub content_type: Option<String>,
        pub original_size: Option<i64>,
        pub kept_seconds: Option<f64>,
        pub duration_seconds: Option<f64>,
    }

    /// Which transcripts to delete.
    #[derive(Clone, Copy)]
    pub enum Which {
        Expired(Timestamp),
        /// One server's oldest, made before a time if there is one.
        Oldest(GuildId, Option<Timestamp>),
    }

    pub async fn store(
        connection: &mut AsyncPgConnection,
        guild_id: GuildId,
        id: &str,
        payload: &[u8],
        created_at: Timestamp,
        expires_at: Option<Timestamp>,
    ) -> QueryResult<()> {
        diesel::insert_into(transcript::table)
            .values((
                transcript::id.eq(id),
                transcript::guild_id.eq(guild_id.to_string()),
                transcript::payload.eq(payload),
                transcript::created_at.eq(created_at),
                transcript::expires_at.eq(expires_at),
                transcript::size.eq(i32::try_from(payload.len()).unwrap_or(i32::MAX)),
            ))
            .execute(connection)
            .await
            .map(drop)
    }

    /// Notes which files a transcript shows.
    pub async fn refer(
        connection: &mut AsyncPgConnection,
        transcript_id: &str,
        media: &[String],
    ) -> QueryResult<()> {
        if media.is_empty() {
            return Ok(());
        }
        let rows: Vec<_> = media
            .iter()
            .map(|id| {
                (
                    transcript_media_reference::transcript_id.eq(transcript_id),
                    transcript_media_reference::media_id.eq(id),
                )
            })
            .collect();
        diesel::insert_into(transcript_media_reference::table)
            .values(rows)
            .on_conflict_do_nothing()
            .execute(connection)
            .await
            .map(drop)
    }

    /// Finds which of these files are already kept.
    pub async fn existing_media(
        connection: &mut AsyncPgConnection,
        ids: &[String],
    ) -> QueryResult<Vec<String>> {
        transcript_media::table
            .filter(transcript_media::id.eq_any(ids))
            .select(transcript_media::id)
            .load(connection)
            .await
    }

    /// Saves files.
    ///
    /// # Returns
    ///
    /// The size of those that weren't there yet.
    pub async fn store_media(
        connection: &mut AsyncPgConnection,
        media: &[NewMedia],
    ) -> QueryResult<i64> {
        let sizes: Vec<i64> = diesel::insert_into(transcript_media::table)
            .values(media)
            .on_conflict(transcript_media::id)
            .do_nothing()
            .returning(transcript_media::size)
            .get_results(connection)
            .await?;
        Ok(sizes.into_iter().sum())
    }

    /// Deletes transcripts.
    ///
    /// # Returns
    ///
    /// The server and size of each.
    pub async fn delete(
        connection: &mut AsyncPgConnection,
        which: Which,
        limit: i64,
    ) -> QueryResult<Vec<(String, i32)>> {
        let mut found = transcript::table
            .select(transcript::id)
            .limit(limit)
            .into_boxed();
        found = match which {
            Which::Expired(now) => found.filter(transcript::expires_at.le(now)),
            Which::Oldest(guild_id, cutoff) => {
                let own = found
                    .filter(transcript::guild_id.eq(guild_id.to_string()))
                    .order(transcript::created_at.asc());
                match cutoff {
                    Some(cutoff) => own.filter(transcript::created_at.le(cutoff)),
                    None => own,
                }
            }
        };
        let ids: Vec<String> = found.load(connection).await?;
        diesel::delete(transcript::table)
            .filter(transcript::id.eq_any(ids))
            .returning((transcript::guild_id, transcript::size))
            .get_results(connection)
            .await
    }

    /// Finds files that no transcript shows, as their IDs and keys.
    pub async fn unused_media(
        connection: &mut AsyncPgConnection,
        created_before: Timestamp,
        limit: i64,
    ) -> QueryResult<Vec<(String, String)>> {
        let references = transcript_media_reference::table
            .filter(transcript_media_reference::media_id.eq(transcript_media::id));
        transcript_media::table
            .filter(transcript_media::created_at.le(created_before))
            .filter(not(exists(references)))
            .select((transcript_media::id, transcript_media::r2_key))
            .limit(limit)
            .load(connection)
            .await
    }

    /// Finds a server's oldest files, as their IDs and keys.
    pub async fn oldest_media(
        connection: &mut AsyncPgConnection,
        guild_id: GuildId,
        created_before: Option<Timestamp>,
        limit: i64,
    ) -> QueryResult<Vec<(String, String)>> {
        let mut oldest = transcript_media::table
            .filter(transcript_media::guild_id.eq(guild_id.to_string()))
            .select((transcript_media::id, transcript_media::r2_key))
            .order(transcript_media::created_at.asc())
            .limit(limit)
            .into_boxed();
        if let Some(cutoff) = created_before {
            oldest = oldest.filter(transcript_media::created_at.le(cutoff));
        }
        oldest.load(connection).await
    }

    /// Deletes files.
    ///
    /// # Returns
    ///
    /// The server and size of each.
    pub async fn delete_media(
        connection: &mut AsyncPgConnection,
        ids: &[String],
    ) -> QueryResult<Vec<(String, i64)>> {
        diesel::delete(transcript_media::table)
            .filter(transcript_media::id.eq_any(ids))
            .returning((transcript_media::guild_id, transcript_media::size))
            .get_results(connection)
            .await
    }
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

    #[test]
    fn reads_attachment_ids() {
        let id = "123456789012345678";
        let of = |text: &str| attachment_id(text).map(str::to_owned);
        let url = format!("https://cdn.discordapp.com/attachments/{id}/{id}/a.png?ex=1");
        assert_eq!(of(&url).as_deref(), Some(id));
        let hidden = url.replace("/attachments", "/ephemeral-attachments");
        assert_eq!(of(&hidden).as_deref(), Some(id));
        assert_eq!(of(&url.replace("cdn.", "evil.")), None);
        assert_eq!(of(&url.replace("/a.png?ex=1", "")), None);
    }
}
