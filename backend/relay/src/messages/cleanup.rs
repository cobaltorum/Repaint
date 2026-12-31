//! Removes messages: ones past their server's age limit, and a server's oldest ones when its
//! storage fills up. The core decides when, since the rules are in its database.
//!
//! Each takes its turn in the shard's queue a little at a time, so lookups never wait long.

use std::{
    fs,
    path::Path,
    sync::Arc,
    time::{Duration, SystemTime},
};

use repaint_service::{info, warning};
use serde::Serialize;

use crate::messages::{
    shard::{RequestError, Requests},
    store::{CLEANUP_CHUNK_SIZE, EXPIRY_CHUNK_SIZE},
};

/// Messages sent up to a time that are removed, except in some servers.
pub struct Expiry {
    pub created_before: i64,
    pub except_guild_ids: Arc<[i64]>,
}

/// What a storage cleanup removed.
#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CleanupResult {
    pub deleted_count: usize,
    pub freed_bytes: i64,
    pub remaining_bytes: i64,
    pub is_target_reached: bool,
}

/// Removes expired messages from every shard.
///
/// # Returns
///
/// How many were removed.
pub async fn delete_expired(
    shards: &[Requests],
    passes: &[Expiry],
    directory: &Path,
) -> Result<usize, RequestError> {
    let mut removed = 0;

    for shard in shards {
        for pass in passes {
            loop {
                let (before, except) = (pass.created_before, Arc::clone(&pass.except_guild_ids));
                let chunk = shard
                    .run_part(move |store| store.delete_expired_chunk(before, &except))
                    .await?;

                removed += chunk;
                if chunk < EXPIRY_CHUNK_SIZE {
                    break;
                }
            }
        }
    }

    if let Some(oldest) = passes.iter().map(|pass| pass.created_before).min() {
        remove_stale_layouts(directory, shards.len(), oldest);
    }
    Ok(removed)
}

/// Removes a server's oldest messages until it stores at most `target_bytes`: first ones sent up
/// to `created_before`, then newer ones when that's allowed.
pub async fn free_storage(
    shard: &Requests,
    guild_id: i64,
    target_bytes: i64,
    created_before: Option<i64>,
    should_bypass_overflow: bool,
) -> Result<CleanupResult, RequestError> {
    let mut cutoffs = vec![created_before.unwrap_or(i64::MAX)];
    if created_before.is_some() && should_bypass_overflow {
        cutoffs.push(i64::MAX);
    }

    let stored = move || shard.run_part(move |store| Ok(store.usage(guild_id)?.bytes));
    let start_bytes = stored().await?;
    let (mut bytes, mut deleted_count) = (start_bytes, 0);

    for cutoff in cutoffs {
        while bytes > target_bytes {
            let chunk = shard
                .run_part(move |store| store.delete_oldest_chunk(guild_id, cutoff))
                .await?;

            deleted_count += chunk;
            bytes = stored().await?;
            if chunk < CLEANUP_CHUNK_SIZE {
                break;
            }
        }
    }

    Ok(CleanupResult {
        deleted_count,
        freed_bytes: (start_bytes - bytes).max(0),
        remaining_bytes: bytes,
        is_target_reached: bytes <= target_bytes,
    })
}

/// Removes the folders of earlier shard counts once none of their files were written to within
/// the retention period. A process still running an old count keeps its files fresh.
fn remove_stale_layouts(directory: &Path, shard_count: usize, created_before: i64) {
    let current = format!("shards-{shard_count}");
    let Ok(entries) = fs::read_dir(directory) else {
        return;
    };
    let cutoff = SystemTime::UNIX_EPOCH + Duration::from_millis(created_before.max(0) as u64);

    for entry in entries.flatten() {
        let name = entry.file_name();
        let name = name.to_string_lossy();
        let is_other_layout = entry.file_type().is_ok_and(|kind| kind.is_dir())
            && name != current
            && name.strip_prefix("shards-").is_some_and(|count| {
                !count.is_empty() && count.bytes().all(|byte| byte.is_ascii_digit())
            });

        if !is_other_layout {
            continue;
        }

        let Ok(files) = fs::read_dir(entry.path()) else {
            continue;
        };
        let is_stale = files.flatten().all(|file| {
            file.metadata()
                .and_then(|metadata| metadata.modified())
                .is_ok_and(|modified| modified <= cutoff)
        });

        if !is_stale {
            continue;
        }

        match fs::remove_dir_all(entry.path()) {
            Ok(()) => info!(
                "Removed the {name} folder: it's from an earlier shard count and its messages have all expired."
            ),
            Err(error) => warning!("Couldn't remove the old {name} folder: {error}"),
        }
    }
}
