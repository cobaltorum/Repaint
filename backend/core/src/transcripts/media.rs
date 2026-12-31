//! Attachments that transcripts keep. The media service buffers every attachment for a day, and
//! those that a transcript shows are copied from there.

use std::{
    collections::{HashMap, HashSet},
    future::Future,
    sync::{Arc, PoisonError},
    time::Duration,
};

use diesel_async::AsyncConnection;
use futures_util::{StreamExt, stream};
use repaint_config::tiers::StorageKind;
use repaint_database::tables::UsageKind;
use repaint_service::warning;
use repaint_storage::{StoredFile, buffer_key, media_key};
use tokio::time::{Instant, timeout_at};

use super::{
    document::{SavedMedia, Snapshot},
    queries::{self, NewMedia},
};
use crate::{app::App, handling::Failure, ids::GuildId, settings::GuildSettings, storage};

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
    pub(super) async fn plan_media(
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
    pub(super) async fn save_media(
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
        let mut used = storage::queries::usage(&mut connection, guild_id, UsageKind::Media).await?;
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
                storage::queries::add_usage(connection, &server, kind, added).await?;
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
    pub(super) fn mark_full(&self, guild_id: GuildId, kind: StorageKind) {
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

#[cfg(test)]
mod tests {
    use super::*;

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
