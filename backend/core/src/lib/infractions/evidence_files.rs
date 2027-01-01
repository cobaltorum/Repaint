//! Files that are kept as evidence, on messages in a channel the server chose.

use std::{
    collections::HashSet,
    sync::{Arc, Mutex, PoisonError},
    time::Duration,
};

use diesel_async::AsyncConnection;
use futures_util::future::join_all;
use jiff::Timestamp;
use repaint_config::infractions::MediaEvidence;
use repaint_responses::{Object, Rendered};
use repaint_service::warning;
use reqwest::Url;
use serde_json::{Value, json};
use tokio::{
    sync::{Semaphore, oneshot},
    task::JoinHandle,
};

use super::{
    Infraction,
    evidence::{
        Evidence,
        queries::{self, FilesMessage},
    },
    infraction_variables, queries as infractions,
};
use crate::{
    app::App,
    arguments::Arguments,
    lib::{
        cache::Member,
        discord::{Attachment, DiscordError, File, ReceivedMessage, Webhook, WebhookMessage},
        error_log::Problem,
        handling::{Failure, Flag, IncomingMessage, Place, Reply},
        settings::GuildSettings,
        utils::{GuildId, UserId, lock},
        variables::{member_variables, object},
    },
};

/// The most files Discord takes on one message.
const FILES_PER_MESSAGE: usize = 10;

/// The most messages that are checked at once.
const SWEEP_SIZE: i64 = 100;

const RETRY_DELAY: Duration = Duration::from_secs(600);
const MAX_RETRY_DELAY: Duration = Duration::from_secs(86_400);

/// How often deleting files fails before the server hears about it.
const REPORTED_FAILURES: i32 = 3;

/// Discord's codes for a file that's too big.
const TOO_BIG: [u64; 2] = [40_005, 50_045];

const UNKNOWN_WEBHOOK: u64 = 10_015;

/// The flag of messages that are only made of components.
const USES_COMPONENTS: u64 = 1 << 15;

const TEXT_DISPLAY: u8 = 10;
const MEDIA_GALLERY: u8 = 12;
const FILE: u8 = 13;

/// A file as its message shows it.
struct Shown {
    name: String,
    content_type: Option<String>,
}

impl From<&Attachment> for Shown {
    fn from(file: &Attachment) -> Self {
        Self {
            name: file.filename.clone(),
            content_type: file.content_type.clone(),
        }
    }
}

/// Deletes the files that no evidence needs anymore, where that failed before.
pub async fn sweep_files(app: &Arc<App>) -> Result<(), Failure> {
    let guilds: Vec<_> = app
        .cache
        .guild_ids()
        .iter()
        .map(ToString::to_string)
        .collect();
    if guilds.is_empty() {
        return Ok(());
    }
    let mut connection = app.database.get().await?;
    let messages = queries::unsettled(&mut connection, &guilds, SWEEP_SIZE).await?;
    drop(connection);
    for message in messages {
        app.settle_message(&message).await?;
    }
    Ok(())
}

impl App {
    /// Posts files in the server's evidence channel, and saves them as evidence.
    pub(super) async fn post_files(
        &self,
        settings: &GuildSettings,
        infraction: &Infraction,
        author_id: UserId,
        files: Vec<Downloaded>,
    ) -> Saved {
        let mut turn = self.following.files.join((settings.id, infraction.id));
        turn.come().await;

        let mut stored = Vec::new();
        let mut left = files.as_slice();
        let posted = async {
            let url = webhook_url(settings).unwrap_or_default();
            let webhook = Webhook::parse(url).ok_or(Failure::Setting(Problem::InvalidWebhook))?;
            let mut open = self.find_open_message(infraction, &webhook).await?;
            while !left.is_empty() {
                let kept = open.as_ref().map_or(0, |open| open.attachments.len());
                let count = left.len().min(FILES_PER_MESSAGE - kept);
                let (batch, rest) = left.split_at(count);
                let sent = self
                    .send_files(settings, infraction, batch, open.as_ref(), &webhook)
                    .await;
                // A new message can still work where changing the old one didn't.
                let (sent, before) = match (sent, open.take()) {
                    (Ok(sent), before) => (sent, before),
                    (Err(_), Some(_)) => continue,
                    (Err(failure), None) => return Err(failure),
                };
                let is_new = |file: &&Attachment| {
                    let known = before.iter().flat_map(|before| &before.attachments);
                    !known.into_iter().any(|known| known.id == file.id)
                };
                let added = sent.attachments.iter().filter(is_new);
                let added: Vec<_> = added.map(|file| file.id.to_string()).collect();
                stored.push(
                    self.remember_files(infraction, &sent, &webhook, author_id, &added)
                        .await?,
                );
                left = rest;
            }
            Ok(())
        };
        let result: Result<(), Failure> = posted.await;

        let mut failed = Vec::new();
        if let Err(failure) = result {
            let is_too_big = matches!(
                &failure,
                Failure::Discord(DiscordError::Refused { code, .. }) if TOO_BIG.contains(code)
            );
            let media = &settings.data.infractions.media_evidence;
            let webhook = media.webhook.as_ref();
            let place = Place {
                guild_id: Some(settings.id),
                channel_id: webhook.and_then(|webhook| webhook.channel_id.parse().ok()),
                ..Place::default()
            };
            self.report(&failure, "Post files in the evidence channel.", place);
            failed.extend(left.iter().map(|file| FailedFile {
                name: file.name.clone(),
                problem: if is_too_big {
                    FileProblem::TooBig
                } else {
                    FileProblem::NotPosted
                },
            }));
        }
        Saved { stored, failed }
    }

    /// Finds the infraction's last message, if it has room for more files.
    async fn find_open_message(
        &self,
        infraction: &Infraction,
        webhook: &Webhook,
    ) -> Result<Option<WebhookMessage>, Failure> {
        let mut connection = self.database.get().await?;
        let (guild_id, id) = (infraction.guild_id, infraction.id);
        let latest = queries::latest_message(&mut connection, guild_id, id).await?;
        drop(connection);
        let Some(latest) = latest.filter(|latest| queries::is_from(latest, webhook.id)) else {
            return Ok(None);
        };
        match self
            .discord
            .webhook_message(webhook, latest.message_id)
            .await
        {
            Ok(message) => {
                Ok(Some(message).filter(|message| message.attachments.len() < FILES_PER_MESSAGE))
            }
            Err(error) if error.is_not_found() => Ok(None),
            Err(error) => Err(error.into()),
        }
    }

    async fn send_files(
        &self,
        settings: &GuildSettings,
        infraction: &Infraction,
        batch: &[Downloaded],
        open: Option<&WebhookMessage>,
        webhook: &Webhook,
    ) -> Result<WebhookMessage, Failure> {
        let kept = open.map_or(&[][..], |open| &open.attachments);
        let taken = kept.iter().map(|file| file.filename.as_str());
        let is_spoiler = settings.data.infractions.media_evidence.spoiler;
        let files = name_files(batch, taken, is_spoiler);
        let new = files.iter().map(|file| Shown {
            name: file.name.clone(),
            content_type: file.content_type.clone(),
        });
        let shown: Vec<_> = kept.iter().map(Shown::from).chain(new).collect();
        let body = self
            .render_files(settings, infraction, &shown, open)
            .await?;

        let Some(open) = open else {
            return Ok(self.discord.post(webhook, &body, &files).await?);
        };
        // Discord drops every file an edit doesn't name.
        let old = kept.iter().map(|file| json!({ "id": file.id }));
        let new = files.iter().enumerate();
        let new = new.map(|(index, file)| json!({ "id": index, "filename": file.name }));
        let attachments = old.chain(new).collect();
        let body = as_edit(open, body, attachments);
        let edited = self
            .discord
            .edit_webhook_message(webhook, open.id, &body, &files);
        Ok(edited.await?)
    }

    async fn render_files(
        &self,
        settings: &GuildSettings,
        infraction: &Infraction,
        files: &[Shown],
        sent: Option<&WebhookMessage>,
    ) -> Result<Object, Failure> {
        let (target, executor) = self.people_of(infraction).await?;
        let mut variables = self.describe("executor", settings.id, &executor);
        variables.extend(self.describe("target", settings.id, &target));
        variables.extend(infraction_variables(infraction));
        variables.insert("file_count".to_owned(), files.len().into());

        let body = match settings.render("evidence.stored", variables)? {
            Rendered::Ready { body, .. } => body,
            // The files are still kept when the server turned the message off.
            _ => Object::from_iter([("allowed_mentions".to_owned(), json!({ "parse": [] }))]),
        };
        let is_spoiler = settings.data.infractions.media_evidence.spoiler;
        let uses_components = sent.is_some_and(|sent| sent.flags & USES_COMPONENTS != 0);
        Ok(show_files(body, files, is_spoiler, uses_components))
    }

    async fn remember_files(
        &self,
        infraction: &Infraction,
        message: &WebhookMessage,
        webhook: &Webhook,
        author_id: UserId,
        added: &[String],
    ) -> Result<Evidence, Failure> {
        let (guild_id, id) = (infraction.guild_id, infraction.id);
        let place = (message.channel_id, message.id);
        let mut connection = self.database.get().await?;
        // Saved first and on its own, so posted files are never without a record.
        let webhook_id = webhook.id.to_string();
        queries::remember_message(&mut connection, guild_id, id, place, webhook_id, added).await?;
        let stored = connection.transaction(async |connection| {
            queries::store_files(connection, guild_id, id, author_id, place, added).await
        });
        stored
            .await
            .map_err(|error: diesel::result::Error| Failure::from(error))
    }

    /// Deletes the files that infractions no longer need, in the background.
    pub(in crate::lib::infractions) fn settle_files(
        &self,
        guild_id: GuildId,
        infractions: Vec<i32>,
    ) {
        if infractions.is_empty() {
            return;
        }
        // It only needs what's shared, but tasks need all of it.
        let Some(app) = self.own.upgrade() else {
            return;
        };
        self.tasks.spawn(async move {
            let settled = async {
                let mut connection = app.database.get().await?;
                let messages = queries::messages_of(&mut connection, guild_id, &infractions);
                let messages = messages.await?;
                drop(connection);
                for message in messages {
                    app.settle_message(&message).await?;
                }
                Ok::<_, Failure>(())
            };
            if let Err(failure) = settled.await {
                let place = Place {
                    guild_id: Some(guild_id),
                    ..Place::default()
                };
                app.report(&failure, "Delete evidence files.", place);
            }
        });
    }

    /// Deletes the files on a message that no evidence needs anymore.
    async fn settle_message(&self, message: &FilesMessage) -> Result<(), Failure> {
        let (guild_id, id) = (message.guild_id, message.message_id);
        let line = (guild_id, message.infraction_id);
        let mut turn = self.following.files.join(line);
        turn.come().await;

        // It may have changed while this waited.
        let mut connection = self.database.get().await?;
        let Some(message) = queries::message(&mut connection, guild_id, id).await? else {
            return Ok(());
        };
        let used = queries::files_in_use(&mut connection, guild_id, id).await?;
        drop(connection);
        let used: HashSet<_> = used.into_iter().collect();
        let known = message.attachment_ids.clone().unwrap_or_default();
        let kept: Vec<_> = known
            .iter()
            .filter(|id| used.contains(*id))
            .cloned()
            .collect();
        if !kept.is_empty() && kept.len() == known.len() {
            return Ok(());
        }

        let settled = async {
            let settings = self.settings.guild(guild_id).await?;
            let media = &settings.data.infractions.media_evidence;
            if message.erase || media.delete_stored_files {
                if kept.is_empty() {
                    self.delete_files_message(&settings, &message).await?;
                } else if !self.drop_files(&settings, &message, &kept).await? {
                    // Only the webhook that sent it can. It goes with its last evidence.
                    return Ok(false);
                }
            }
            Ok::<_, Failure>(true)
        };
        let (attempts, delay) = match settled.await {
            Ok(true) => {
                let mut connection = self.database.get().await?;
                queries::keep_files(&mut connection, &message, &kept).await?;
                return Ok(());
            }
            Ok(false) => (message.attempts, MAX_RETRY_DELAY),
            Err(failure) => {
                let attempts = message.attempts + 1;
                if attempts == REPORTED_FAILURES {
                    let place = Place {
                        guild_id: Some(guild_id),
                        channel_id: Some(message.channel_id),
                        ..Place::default()
                    };
                    self.report(&failure, "Delete files from the evidence channel.", place);
                }
                let doubled = 2_u32.saturating_pow(message.attempts.unsigned_abs());
                (
                    attempts,
                    RETRY_DELAY.saturating_mul(doubled).min(MAX_RETRY_DELAY),
                )
            }
        };
        let at = Timestamp::now()
            .checked_add(delay)
            .unwrap_or(Timestamp::MAX);
        let mut connection = self.database.get().await?;
        queries::postpone(&mut connection, &message, attempts, at).await?;
        Ok(())
    }

    async fn delete_files_message(
        &self,
        settings: &GuildSettings,
        message: &FilesMessage,
    ) -> Result<(), Failure> {
        if let Some(webhook) = sender(settings, message) {
            let deleted = self
                .discord
                .delete_webhook_message(&webhook, message.message_id);
            match deleted.await {
                Ok(()) => return Ok(()),
                // The webhook being gone says nothing about its message.
                Err(error) if is_unknown_webhook(&error) => {}
                Err(error) if error.is_not_found() => return Ok(()),
                Err(error) => return Err(error.into()),
            }
        }
        let (channel_id, id) = (message.channel_id, message.message_id);
        match self.discord.delete_message(channel_id, id, None).await {
            Err(error) if !error.is_not_found() => Err(error.into()),
            _ => Ok(()),
        }
    }

    /// Takes files off a message.
    ///
    /// # Returns
    ///
    /// Whether it could, since only the webhook that sent the message can edit it.
    async fn drop_files(
        &self,
        settings: &GuildSettings,
        message: &FilesMessage,
        kept: &[String],
    ) -> Result<bool, Failure> {
        let Some(webhook) = sender(settings, message) else {
            return Ok(false);
        };
        let mut connection = self.database.get().await?;
        let (guild_id, id) = (message.guild_id, message.infraction_id);
        let infraction = infractions::find(&mut connection, guild_id, id).await?;
        drop(connection);
        let missing = || Failure::Other(format!("infraction {id} is gone"));
        let infraction = infraction.ok_or_else(missing)?;

        let edited = async {
            let sent = self.discord.webhook_message(&webhook, message.message_id);
            let sent = sent.await?;
            // Files the server chose to keep earlier stay, though Repaint no longer lists them.
            let known = message.attachment_ids.iter().flatten();
            let dropped: HashSet<_> = known.filter(|id| !kept.contains(id)).collect();
            let files = sent.attachments.iter();
            let files: Vec<_> = files
                .filter(|file| !dropped.contains(&file.id.to_string()))
                .collect();
            let shown: Vec<_> = files.iter().map(|file| Shown::from(*file)).collect();
            let body = self
                .render_files(settings, &infraction, &shown, Some(&sent))
                .await?;
            let attachments = files.iter().map(|file| json!({ "id": file.id })).collect();
            let body = as_edit(&sent, body, attachments);
            self.discord
                .edit_webhook_message(&webhook, sent.id, &body, &[])
                .await?;
            Ok(true)
        };
        match edited.await {
            Err(Failure::Discord(error)) if error.is_not_found() => Ok(!is_unknown_webhook(&error)),
            result => result,
        }
    }
}

fn webhook_url(settings: &GuildSettings) -> Option<&str> {
    let webhook = settings.data.infractions.media_evidence.webhook.as_ref()?;
    Some(&webhook.url)
}

/// Gets the webhook that sent a message, if the server still uses it.
fn sender(settings: &GuildSettings, message: &FilesMessage) -> Option<Webhook> {
    Webhook::parse(webhook_url(settings)?).filter(|webhook| queries::is_from(message, webhook.id))
}

fn is_unknown_webhook(error: &DiscordError) -> bool {
    matches!(
        error,
        DiscordError::Refused {
            code: UNKNOWN_WEBHOOK,
            ..
        }
    )
}

/// Turns a new message into an edit of one that was sent.
fn as_edit(sent: &WebhookMessage, mut body: Object, attachments: Vec<Value>) -> Object {
    let mut edit = Object::new();
    edit.insert(
        "components".to_owned(),
        body.remove("components").unwrap_or_else(|| json!([])),
    );
    for key in ["flags", "allowed_mentions"] {
        if let Some(value) = body.remove(key) {
            edit.insert(key.to_owned(), value);
        }
    }
    // An ordinary message keeps what an edit leaves out; one of components takes neither.
    if sent.flags & USES_COMPONENTS == 0 {
        let content = body.remove("content").unwrap_or_default();
        edit.insert("content".to_owned(), content);
        let embeds = body.remove("embeds").unwrap_or_else(|| json!([]));
        edit.insert("embeds".to_owned(), embeds);
    }
    edit.insert("attachments".to_owned(), attachments.into());
    edit
}

/// Names files the way Discord would, since a message of components has to name them too.
fn name_files<'a>(
    files: &[Downloaded],
    taken: impl Iterator<Item = &'a str>,
    is_spoiler: bool,
) -> Vec<File> {
    const SPOILER: &str = "SPOILER_";
    let mut names: HashSet<String> = taken.map(str::to_owned).collect();
    files
        .iter()
        .map(|file| {
            let plain = file.name.trim_start_matches(SPOILER);
            let mut clean = String::new();
            for character in plain.chars() {
                if character.is_ascii_alphanumeric() || "_.-".contains(character) {
                    clean.push(character);
                } else {
                    clean.extend(std::iter::repeat_n('_', character.len_utf16()));
                }
            }
            let clean = &clean[clean.len().saturating_sub(100)..];
            let base = format!("{}{clean}", if is_spoiler { SPOILER } else { "" });
            let dot = base.rfind('.').filter(|dot| *dot > 0);
            let (stem, extension) = base.split_at(dot.unwrap_or(base.len()));

            let mut name = base.clone();
            let mut copy = 2;
            while names.contains(&name) {
                name = format!("{stem}-{copy}{extension}");
                copy += 1;
            }
            names.insert(name.clone());
            File {
                name,
                data: file.data.clone(),
                content_type: file.content_type.clone(),
            }
        })
        .collect()
}

/// Adds files to a message of components, which only shows those it names.
fn show_files(
    mut body: Object,
    files: &[Shown],
    is_spoiler: bool,
    uses_components: bool,
) -> Object {
    let flags = body
        .get("flags")
        .and_then(Value::as_u64)
        .unwrap_or_default();
    if !uses_components && flags & USES_COMPONENTS == 0 {
        return body;
    }

    let mut components = Vec::new();
    let content = body.remove("content");
    if let Some(content) = content.filter(|text| text.as_str().is_some_and(|text| !text.is_empty()))
    {
        components.push(json!({ "type": TEXT_DISPLAY, "content": content }));
    }
    body.remove("embeds");
    if let Some(Value::Array(own)) = body.remove("components") {
        components.extend(own);
    }
    let (gallery, others): (Vec<_>, Vec<_>) = files.iter().partition(|file| is_picture(file));
    let address = |file: &Shown| json!({ "url": format!("attachment://{}", file.name) });
    if !gallery.is_empty() {
        let items: Vec<_> = gallery
            .into_iter()
            .map(|file| json!({ "media": address(file), "spoiler": is_spoiler }))
            .collect();
        components.push(json!({ "type": MEDIA_GALLERY, "items": items }));
    }
    components.extend(
        others
            .into_iter()
            .map(|file| json!({ "type": FILE, "file": address(file), "spoiler": is_spoiler })),
    );
    body.insert("flags".to_owned(), (flags | USES_COMPONENTS).into());
    body.insert("components".to_owned(), components.into());
    body
}

/// Whether Discord can show a file as a picture or video.
fn is_picture(file: &Shown) -> bool {
    const TYPES: [&str; 9] = [
        "image/png",
        "image/jpg",
        "image/jpeg",
        "image/gif",
        "image/webp",
        "image/avif",
        "video/mp4",
        "video/webm",
        "video/quicktime",
    ];
    let kind = file.content_type.as_deref().unwrap_or_default();
    let kind = kind.split(|character: char| !character.is_ascii_alphanumeric() && character != '/');
    let kind = kind.into_iter().next().unwrap_or_default();
    TYPES.iter().any(|known| known.eq_ignore_ascii_case(kind))
}

// Taking over files that someone gives as evidence.

const MEGABYTE: u64 = 1_048_576;

/// The largest file that webhooks can post in a server with enough boosts.
const MAX_FILE_SIZE: u64 = 50 * MEGABYTE;

/// The same, in the others.
const MAX_UNBOOSTED_FILE_SIZE: u64 = 20 * MEGABYTE;

/// The most that's held in memory for one infraction.
const MAX_UPLOAD_SIZE: u64 = 100 * MEGABYTE;

const DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(60);

/// How many infractions' files are held in memory at once. The others wait.
static ROOM: Semaphore = Semaphore::const_new(3);

pub const FILES_FLAG: Flag = Flag::switch(&["files", "f"]);
pub const NO_FILES_FLAG: Flag = Flag::switch(&["no-files", "nf"]);

pub fn file_option() -> Value {
    json!({
        "name": "file",
        "type": 11,
        "description":
            "A file backing the infraction, when the server saves files as evidence.",
        "required": false,
    })
}

/// The files that could be evidence, and what was said about them.
#[derive(Debug, Default)]
pub struct EvidenceFiles {
    attached: Vec<Attachment>,
    /// Those of the message that's replied to, or that a menu was opened on.
    replied: Vec<Attachment>,
    /// Whether that message's files count without being asked for.
    is_automatic: bool,
    is_wanted: bool,
    is_unwanted: bool,
    /// Whether files can only have been attached as evidence.
    is_deliberate: bool,
}

/// Why a file couldn't be saved.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum FileProblem {
    TooBig,
    Unavailable,
    NotPosted,
}

#[derive(Clone, Debug)]
pub struct FailedFile {
    pub name: String,
    pub problem: FileProblem,
}

/// A file that's held in memory.
#[derive(Clone, Debug)]
pub struct Downloaded {
    pub name: String,
    pub content_type: Option<String>,
    pub data: Vec<u8>,
}

/// How saving files went.
#[derive(Debug, Default)]
pub struct Saved {
    pub stored: Vec<Evidence>,
    pub failed: Vec<FailedFile>,
}

/// Files that will be saved with an infraction.
pub struct MediaUpload {
    files: Vec<Attachment>,
}

/// Files that are being downloaded. They're only posted once there's an infraction for them.
pub struct RunningUpload {
    infraction: oneshot::Sender<Infraction>,
    saving: JoinHandle<Saved>,
    names: Vec<String>,
}

impl EvidenceFiles {
    /// Takes the files of a command that was typed, and of the message it replies to.
    ///
    /// # Arguments
    ///
    /// * `is_automatic` - Whether the message it replies to is what the infraction is about.
    pub fn typed(message: &IncomingMessage, arguments: &Arguments, is_automatic: bool) -> Self {
        let replied = message.replied.as_ref();
        Self {
            attached: message.attachments.clone(),
            replied: replied.map_or_else(Vec::new, |replied| replied.attachments.clone()),
            is_automatic,
            is_wanted: arguments.has(FILES_FLAG.keys),
            is_unwanted: arguments.has(NO_FILES_FLAG.keys),
            is_deliberate: false,
        }
    }

    /// Takes the files that were picked in a command's options.
    pub fn picked<'a>(files: impl IntoIterator<Item = Option<&'a Attachment>>) -> Self {
        Self {
            attached: files.into_iter().flatten().cloned().collect(),
            is_deliberate: true,
            ..Self::default()
        }
    }

    /// Takes the files of the message a menu was opened on.
    pub fn of_message(message: Option<&ReceivedMessage>) -> Self {
        Self {
            replied: message.map_or_else(Vec::new, |message| message.attachments.clone()),
            is_automatic: true,
            ..Self::default()
        }
    }

    /// Whether files can only have been attached as evidence.
    pub fn deliberate(mut self) -> Self {
        self.is_deliberate = true;
        self
    }

    /// Picks the files to save, or gets the message that says why they can't be.
    ///
    /// # Arguments
    ///
    /// * `has_evidence` - Whether links or text were given, which makes files evidence too.
    pub(super) fn select(
        self,
        has_evidence: bool,
        settings: &GuildSettings,
    ) -> Result<Vec<Attachment>, &'static str> {
        if self.is_wanted && self.is_unwanted {
            return Err("evidence.files_conflict");
        }
        let media = &settings.data.infractions.media_evidence;
        if !is_enabled(media) {
            let is_given = !self.attached.is_empty() && (self.is_deliberate || has_evidence);
            return if is_given || self.is_wanted {
                Err("evidence.attachments_refused")
            } else {
                Ok(Vec::new())
            };
        }
        let mut files = self.attached;
        let is_automatic = self.is_automatic && !self.is_unwanted && media.save_replied_files;
        if self.is_wanted || is_automatic {
            files.extend(self.replied);
        }
        Ok(files)
    }
}

/// Whether a server saves files, which takes a channel and accepting the warning.
pub fn is_enabled(media: &MediaEvidence) -> bool {
    media.enabled && media.webhook.is_some() && media.acceptance.is_some()
}

impl MediaUpload {
    pub(super) fn new(files: Vec<Attachment>) -> Option<Self> {
        (!files.is_empty()).then_some(Self { files })
    }

    /// Starts to download the files.
    pub fn start(
        self,
        app: &Arc<App>,
        settings: &Arc<GuildSettings>,
        executor: &Member,
    ) -> RunningUpload {
        let (infraction, given) = oneshot::channel::<Infraction>();
        let names = self.files.iter().map(|file| file.filename.clone());
        let names = names.collect();
        let (own, settings, author_id) = (Arc::clone(app), Arc::clone(settings), executor.id());
        let saving = app.tasks.spawn(async move {
            let _room = ROOM.acquire().await;
            let (files, mut failed) = download_all(&own, settings.id, &self.files).await;
            // Without an infraction, nobody was punished.
            let Ok(infraction) = given.await else {
                return Saved::default();
            };
            if files.is_empty() {
                return Saved {
                    stored: Vec::new(),
                    failed,
                };
            }
            let mut saved = own
                .post_files(&settings, &infraction, author_id, files)
                .await;
            failed.append(&mut saved.failed);
            Saved { failed, ..saved }
        });
        RunningUpload {
            infraction,
            saving,
            names,
        }
    }
}

impl RunningUpload {
    /// Saves the files with an infraction, and waits until they are.
    pub async fn finish(self, infraction: Infraction) -> Saved {
        let _ = self.infraction.send(infraction);
        self.saving.await.unwrap_or_else(|_| Saved {
            stored: Vec::new(),
            failed: self
                .names
                .into_iter()
                .map(|name| FailedFile {
                    name,
                    problem: FileProblem::NotPosted,
                })
                .collect(),
        })
    }
}

impl Saved {
    /// Says which files couldn't be saved, or nothing when all of them were.
    pub fn explain(
        &self,
        settings: &GuildSettings,
        app: &App,
        executor: &Member,
        infraction_id: i32,
    ) -> Result<Option<Reply>, Failure> {
        if self.failed.is_empty() {
            return Ok(None);
        }
        let failed: Vec<_> = self
            .failed
            .iter()
            .map(|file| {
                json!({
                    "name": file.name,
                    "is_too_big": file.problem == FileProblem::TooBig,
                    "is_unavailable": file.problem == FileProblem::Unavailable,
                })
            })
            .collect();
        let mut variables = member_variables("executor", &app.cache, settings.id, executor);
        variables.extend(object!({
            "infraction_id": infraction_id,
            "file_limit_mb": file_limit(app, settings.id) / MEGABYTE,
            "failed_files": failed,
        }));
        settings.reply("evidence.files_failed", variables).map(Some)
    }
}

fn file_limit(app: &App, guild_id: GuildId) -> u64 {
    let guild = app.cache.guild(guild_id);
    if guild.is_some_and(|guild| guild.premium_tier >= 2) {
        MAX_FILE_SIZE
    } else {
        MAX_UNBOOSTED_FILE_SIZE
    }
}

async fn download_all(
    app: &App,
    guild_id: GuildId,
    files: &[Attachment],
) -> (Vec<Downloaded>, Vec<FailedFile>) {
    let limit = file_limit(app, guild_id);
    let failed = Mutex::new(Vec::new());
    let fail = |file: &Attachment, problem| {
        let mut failed = lock(&failed);
        failed.push(FailedFile {
            name: file.filename.clone(),
            problem,
        });
    };

    let mut room = MAX_UPLOAD_SIZE;
    let mut downloads = Vec::new();
    for file in files {
        if file.size > limit || file.size > room {
            fail(file, FileProblem::TooBig);
            continue;
        }
        room -= file.size;
        let fail = &fail;
        downloads.push(async move {
            match download(app, file, limit).await {
                Ok(data) => Some(Downloaded {
                    name: file.filename.clone(),
                    content_type: file.content_type.clone(),
                    data,
                }),
                Err(problem) => {
                    let size = file.size;
                    warning!(
                        "Couldn't download an evidence file of {size} bytes for server \
                         {guild_id}: {problem}."
                    );
                    fail(file, FileProblem::Unavailable);
                    None
                }
            }
        });
    }
    let files = join_all(downloads).await.into_iter().flatten().collect();
    (
        files,
        failed.into_inner().unwrap_or_else(PoisonError::into_inner),
    )
}

async fn download(app: &App, file: &Attachment, limit: u64) -> Result<Vec<u8>, String> {
    if !is_discord_media(&file.url) {
        return Err("it isn't hosted by Discord".to_owned());
    }
    let read = async {
        // The address says who can see the file, so errors leave it out.
        let hide = |error: reqwest::Error| error.without_url().to_string();
        let mut response = app.downloads.get(&file.url).send().await.map_err(hide)?;
        if !response.status().is_success() {
            return Err(format!("Discord answered {}", response.status().as_u16()));
        }
        let mut data = Vec::new();
        while let Some(chunk) = response.chunk().await.map_err(hide)? {
            if (data.len() + chunk.len()) as u64 > limit {
                return Err("it's over the limit".to_owned());
            }
            data.extend_from_slice(&chunk);
        }
        Ok(data)
    };
    tokio::time::timeout(DOWNLOAD_TIMEOUT, read)
        .await
        .unwrap_or_else(|_| Err("it took too long".to_owned()))
}

/// Whether Discord itself hosts what's at an address.
pub fn is_discord_media(url: &str) -> bool {
    let Ok(url) = Url::parse(url) else {
        return false;
    };
    let host = url.host_str().unwrap_or_default();
    let is_plain = url.port().is_none() && url.username().is_empty() && url.password().is_none();
    let is_proxy = host
        .strip_prefix("images-ext-")
        .and_then(|rest| rest.strip_suffix(".discordapp.net"))
        .is_some_and(|number| {
            !number.is_empty() && number.bytes().all(|byte| byte.is_ascii_digit())
        });
    url.scheme() == "https" && is_plain && (MEDIA_HOSTS.contains(&host) || is_proxy)
}

const MEDIA_HOSTS: [&str; 2] = ["cdn.discordapp.com", "media.discordapp.net"];

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_files_like_discord() {
        let file = |name: &str| Downloaded {
            name: name.to_owned(),
            content_type: None,
            data: Vec::new(),
        };
        let files = [
            file("SPOILER_a b.png"),
            file("a_b.png"),
            file("🎨"),
            file(".env"),
        ];
        let named = |is_spoiler| {
            let named = name_files(&files, ["a_b-2.png"].into_iter(), is_spoiler);
            named.into_iter().map(|file| file.name).collect::<Vec<_>>()
        };
        assert_eq!(named(false), ["a_b.png", "a_b-3.png", "__", ".env"]);
        assert_eq!(named(true)[0], "SPOILER_a_b.png");
    }
}
