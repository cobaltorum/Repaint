//! Pictures and videos: requests to the media service, image addresses, and how much is stored.

use std::{collections::HashMap, sync::Mutex, time::Duration};

use base64::{Engine, prelude::BASE64_STANDARD as STANDARD};
use jiff::Timestamp;
use repaint_config::tiers::StorageKind;
use repaint_service::{
    Address,
    protocol::media::{
        FrameLimits, FramesReply, FramesRequest, OP_FRAMES, OP_PRINT, PrintRequest, VERSION,
    },
};

use crate::{
    app::App,
    lib::{
        cache::{Guild, Member, User},
        error_log::{Problem, Report},
        settings::GuildSettings,
        socket::{RequestError, Socket},
        utils::{GuildId, UserId, lock},
    },
};

/// How long reading a message's media may take.
const FRAMES_TIMEOUT: Duration = Duration::from_secs(45);

const AVATAR_TIMEOUT: Duration = Duration::from_secs(5);

/// How much longer a fingerprint may take than its download.
const PRINT_MARGIN: Duration = Duration::from_secs(5);

/// The media service. Unlike the relay, Repaint works without it: it's only connected to when
/// something needs it.
pub struct Media {
    socket: Socket,
}

impl Media {
    pub fn new() -> Self {
        Self {
            socket: Socket::new("media service", Address::read("media"), VERSION),
        }
    }

    /// Reads media into JPEGs.
    ///
    /// # Arguments
    ///
    /// * `items` - Each item's Discord URL, its source (`attachment`, `embed`, `sticker` or
    ///   `emoji`), and its size if it's known.
    pub async fn frames(
        &self,
        items: Vec<(String, String, Option<u64>)>,
        limits: FrameLimits,
    ) -> Result<FramesReply, RequestError> {
        let request = FramesRequest(items, limits);
        self.socket
            .request(OP_FRAMES, &request, FRAMES_TIMEOUT)
            .await
    }

    /// Makes a picture's fingerprint, or none when it can't be read as one.
    pub async fn print(
        &self,
        url: String,
        max_bytes: u64,
        patience: Duration,
    ) -> Result<Option<String>, RequestError> {
        let request = PrintRequest(url, max_bytes, patience.as_millis() as u64);
        self.socket
            .request(OP_PRINT, &request, patience + PRINT_MARGIN)
            .await
    }
}

// Addresses of the images on Discord's servers.

const ORIGIN: &str = "https://cdn.discordapp.com";

/// Gets a user's own avatar, or the one Discord gives them without one.
pub fn avatar(user: &User) -> String {
    match &user.avatar {
        Some(hash) => image("avatars", user.id.get(), hash),
        None => default_avatar(user.id),
    }
}

fn default_avatar(id: UserId) -> String {
    format!("{ORIGIN}/embed/avatars/{}.png", (id.get() >> 22) % 6)
}

impl App {
    /// Downloads Repaint's avatar for a new webhook, as a data URL. None when that fails, since
    /// webhooks work without one.
    pub async fn own_avatar(&self) -> Option<String> {
        let address = avatar(&self.cache.me()?.user);
        // Discord's default format loses the avatar's transparency and detail.
        let (address, _) = address.rsplit_once('.')?;
        let request = self.downloads.get(format!("{address}.png?size=512"));
        let found = request.timeout(AVATAR_TIMEOUT).send().await.ok()?;
        let image = found.error_for_status().ok()?.bytes().await.ok()?;
        Some(format!("data:image/png;base64,{}", STANDARD.encode(image)))
    }
}

pub fn user_banner(user: &User) -> Option<String> {
    let hash = user.banner.as_deref()?;
    Some(image("banners", user.id.get(), hash))
}

/// Gets the avatar a member has in one server, or else their own.
pub fn member_avatar(guild_id: GuildId, member: &Member) -> String {
    match &member.avatar {
        Some(hash) => member_image(guild_id, member, "avatars", hash),
        None => avatar(&member.user),
    }
}

/// Gets the banner a member has in one server.
pub fn member_banner(guild_id: GuildId, member: &Member) -> Option<String> {
    let hash = member.banner.as_deref()?;
    Some(member_image(guild_id, member, "banners", hash))
}

fn member_image(guild_id: GuildId, member: &Member, folder: &str, hash: &str) -> String {
    let folder = format!("guilds/{guild_id}/users/{}/{folder}", member.id());
    address(&folder, hash)
}

pub fn guild_icon(guild: &Guild) -> Option<String> {
    let hash = guild.icon.as_deref()?;
    Some(image("icons", guild.id.get(), hash))
}

pub fn guild_banner(guild: &Guild) -> Option<String> {
    let hash = guild.banner.as_deref()?;
    Some(image("banners", guild.id.get(), hash))
}

fn image(folder: &str, id: u64, hash: &str) -> String {
    address(&format!("{folder}/{id}"), hash)
}

fn address(folder: &str, hash: &str) -> String {
    // Discord marks animated images in their name.
    let extension = if hash.starts_with("a_") {
        "gif"
    } else {
        "webp"
    };
    format!("{ORIGIN}/{folder}/{hash}.{extension}")
}

// How much each server stores, and when it has to make room.

/// How long a server waits before another cleanup of the same kind, in milliseconds.
const PAUSE: i64 = 60_000;

/// What a cleanup may delete.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct CleanupPlan {
    /// How much may be left, in bytes.
    pub target: i64,
    /// Only what's older goes, or everything may.
    pub created_before: Option<Timestamp>,
    /// Whether newer things go too when the older ones aren't enough.
    pub takes_newer: bool,
}

/// Decides when servers' cleanup rules run.
#[derive(Default)]
pub struct CleanupRules {
    known: Mutex<HashMap<(GuildId, StorageKind), Cleanup>>,
}

#[derive(Default)]
struct Cleanup {
    /// In milliseconds since 1970.
    last_run: i64,
    /// What was left after a cleanup that couldn't free enough. Until that changes, another
    /// wouldn't either.
    stuck_at: Option<i64>,
}

impl GuildSettings {
    pub fn storage_quota(&self, kind: StorageKind) -> i64 {
        self.limit(kind.quota())
    }

    pub fn is_storage_full(&self, kind: StorageKind, used: i64) -> bool {
        used >= self.storage_quota(kind)
    }
}

impl CleanupRules {
    /// Gets what a server's rule wants deleted now, if anything. That counts as a run.
    pub fn plan(
        &self,
        settings: &GuildSettings,
        kind: StorageKind,
        used: i64,
    ) -> Option<CleanupPlan> {
        let rules = &settings.data.storage.cleanup;
        let rule = match kind {
            StorageKind::Messages => &rules.messages,
            StorageKind::Transcripts => &rules.transcripts,
            StorageKind::Media => &rules.media,
            StorageKind::Detection => &rules.detection,
        };

        let part = |percent: i64| settings.storage_quota(kind) as f64 * percent as f64 / 100.0;
        if !rule.enabled || (used as f64) < part(rule.trigger_percent) {
            return None;
        }

        let now = Timestamp::now().as_millisecond();
        let mut known = lock(&self.known);
        let cleanup = known.entry((settings.id, kind)).or_default();
        if now - cleanup.last_run < PAUSE || cleanup.stuck_at == Some(used) {
            return None;
        }

        cleanup.last_run = now;
        let cutoff = rule.older_than_ms.map(|age| now - age);

        Some(CleanupPlan {
            target: part(rule.target_percent) as i64,
            created_before: cutoff.and_then(|cutoff| Timestamp::from_millisecond(cutoff).ok()),
            takes_newer: rule.bypass_overflow,
        })
    }

    /// Notes how much a cleanup left.
    pub fn finish(&self, guild_id: GuildId, kind: StorageKind, left: i64, target: i64) {
        let mut known = lock(&self.known);
        let cleanup = known.entry((guild_id, kind)).or_default();
        cleanup.stuck_at = (left > target).then_some(left);
    }
}

impl App {
    /// Notes in a server's error log that nothing more of a kind can be stored.
    pub fn report_full_storage(&self, guild_id: GuildId, kind: StorageKind) {
        let name = kind.quota().definition().label.to_lowercase();
        let operation = format!("Store new {name}.");
        self.errors
            .record(Report::new(guild_id, Problem::StorageFull, &operation));
    }
}

pub mod queries {
    use diesel::{
        ExpressionMethods, OptionalExtension, QueryDsl, QueryResult, dsl::sql, sql_types::BigInt,
    };
    use diesel_async::{AsyncPgConnection, RunQueryDsl};
    use repaint_database::tables::{UsageKind, guild_storage_usage};

    use crate::lib::utils::GuildId;

    /// Gets how many bytes a server stores.
    pub async fn usage(
        connection: &mut AsyncPgConnection,
        guild_id: GuildId,
        kind: UsageKind,
    ) -> QueryResult<i64> {
        let used = guild_storage_usage::table
            .find((guild_id.to_string(), kind))
            .select(guild_storage_usage::bytes)
            .first(connection)
            .await
            .optional()?;
        Ok(used.unwrap_or_default())
    }

    /// Counts bytes that were stored, or with a negative number deleted.
    pub async fn add_usage(
        connection: &mut AsyncPgConnection,
        guild_id: &str,
        kind: UsageKind,
        change: i64,
    ) -> QueryResult<()> {
        if change == 0 {
            return Ok(());
        }

        let bytes = sql::<BigInt>(r#"greatest(0, "GuildStorageUsage"."bytes" + "#)
            .bind::<BigInt, _>(change)
            .sql(")");
        diesel::insert_into(guild_storage_usage::table)
            .values((
                guild_storage_usage::guild_id.eq(guild_id),
                guild_storage_usage::kind.eq(kind),
                guild_storage_usage::bytes.eq(change.max(0)),
            ))
            .on_conflict((guild_storage_usage::guild_id, guild_storage_usage::kind))
            .do_update()
            .set(guild_storage_usage::bytes.eq(bytes))
            .execute(connection)
            .await
            .map(drop)
    }

    /// Finds the servers that store at least so much.
    pub async fn guilds_above(
        connection: &mut AsyncPgConnection,
        kind: UsageKind,
        bytes: i64,
    ) -> QueryResult<Vec<String>> {
        guild_storage_usage::table
            .filter(guild_storage_usage::kind.eq(kind))
            .filter(guild_storage_usage::bytes.ge(bytes))
            .select(guild_storage_usage::guild_id)
            .load(connection)
            .await
    }
}
