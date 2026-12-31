//! Copies of messages that are kept once the messages themselves are gone. They're encrypted
//! with a key that's only in their links, so nobody else can read them, Repaint included.

mod cleanup;
mod document;
mod media;
mod queries;

use std::{
    collections::{BTreeMap, HashMap, HashSet},
    sync::{Arc, Mutex},
    time::Duration,
};

use diesel_async::AsyncConnection;
use futures_util::{StreamExt, stream};
use jiff::{Timestamp, ToSpan};
use repaint_config::tiers::{Limit, StorageKind};
use repaint_database::tables::UsageKind;
use repaint_service::environment;
use repaint_storage::R2;
use reqwest::Url;
use tokio::{sync::Semaphore, time};

use crate::{
    app::App,
    error_log::{Problem, Report},
    handling::{Failure, Place},
    ids::{ChannelId, GuildId, UserId},
    images,
    messages::Message,
    settings::GuildSettings,
    storage,
    variables::iso,
};
pub use cleanup::clean_up;
use document::{Author, Document, Snapshot};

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

        let id = document::random_id()?;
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
                storage::queries::add_usage(connection, &server, kind, size).await?;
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
                    (Some(member), _) => Some(images::member_avatar(guild_id, member)),
                    (None, user) => user.as_ref().map(|user| images::avatar(user)),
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
        for (kind, digits) in document::mentions(&text) {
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
