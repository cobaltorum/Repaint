//! Taking over files that someone gives as evidence.

use std::{
    sync::{Arc, Mutex, PoisonError},
    time::Duration,
};

use futures_util::future::join_all;
use repaint_config::infractions::MediaEvidence;
use repaint_responses::Rendered;
use repaint_service::warning;
use reqwest::Url;
use serde_json::{Value, json};
use tokio::{
    sync::{Semaphore, oneshot},
    task::JoinHandle,
};

use super::{super::Infraction, Evidence};
use crate::{
    app::App,
    cache::member::Member,
    discord::{Attachment, ReceivedMessage},
    handling::{Arguments, Failure, Flag, IncomingMessage},
    ids::GuildId,
    settings::GuildSettings,
    variables::{member_variables, object},
};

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
    ) -> Result<Option<Rendered>, Failure> {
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
        Ok(Some(settings.render("evidence.files_failed", variables)?))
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
        let mut failed = failed.lock().unwrap_or_else(PoisonError::into_inner);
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
