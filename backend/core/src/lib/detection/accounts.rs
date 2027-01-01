//! What members' profiles say: their names, pictures, server tag and custom status. Repaint only
//! keeps hashes of these, to notice what changed, and has what's new scanned.

use std::{
    collections::{BTreeMap, HashMap, HashSet, VecDeque},
    mem,
    sync::{
        Arc, Mutex,
        atomic::{AtomicUsize, Ordering},
    },
    time::{Duration, Instant},
};

use base64::{Engine, prelude::BASE64_URL_SAFE_NO_PAD};
use futures_util::{StreamExt, stream};
use hmac::{Hmac, KeyInit, Mac};
use indexmap::IndexMap;
use jiff::Timestamp;
use repaint_config::tiers::Limit;
use repaint_database::tables::DetectionGapReason;
use repaint_service::environment;
use repaint_text::{is_whitespace, trim};
use serde::Deserialize;
use sha2::Sha256;
use tokio::sync::Semaphore;

use super::{
    NewGap,
    cases::utc_day,
    queue::Job,
    risk::{PeakKind, member_subject},
    scanning::{ProfileReading, redis_failed},
};
use crate::{
    app::App,
    lib::{
        cache::{AvatarDecoration, Member},
        error_log::{Problem, Report},
        handling::{Failure, Place},
        logging::names,
        settings::GuildSettings,
        utils::{Bounded, GuildId, Lines, RoleId, UserId, lock},
    },
};

/// The parts of a profile, as settings and the database name them, in the order cases list them.
const SURFACES: [Surface; 10] = [
    "username",
    "display_name",
    "nickname",
    "avatar",
    "server_avatar",
    "avatar_decoration",
    "banner",
    "server_banner",
    "server_tag",
    STATUS,
];

const STATUS: Surface = "custom_status";
const BANNER: Surface = "banner";

/// Those that a member's history keeps.
const NAMES: [Surface; 3] = ["username", "display_name", "nickname"];

type Surface = &'static str;

/// What each surface holds. An empty one holds nothing, and one that's missing isn't known.
type Values = BTreeMap<Surface, String>;

/// The hash of each value. Nothing stays empty.
type Hashes = BTreeMap<Surface, String>;

/// How many members' fingerprints are remembered, so most changes need no query.
const MAX_HELD: usize = 50_000;

/// How many members' changes are taken in at once, and how many wait for that.
const MAX_RUNNING: usize = 50;
const MAX_WAITING: usize = 10_000;

/// How often servers are looked through for profiles to read or forget.
const LISTED_EVERY: Duration = Duration::from_secs(60);

/// How many requests for profiles are sent to Discord in a second, by every process together.
const REQUESTS_PER_SECOND: i64 = 2;

/// How many members Discord lists at once.
const MEMBER_PAGE: usize = 1_000;

/// How long a server's number of fingerprints is trusted before they're counted again.
const COUNTED_FOR: Duration = Duration::from_secs(60);

const OPERATION: &str = "Could not take in a member's profile.";

/// Gets the surfaces that a server has read.
fn active_surfaces(settings: &GuildSettings) -> Vec<Surface> {
    let on = &settings.data.detection.account_content.surfaces;
    let on = [
        on.username,
        on.display_name,
        on.nickname,
        on.avatar,
        on.server_avatar,
        on.avatar_decoration,
        on.banner,
        on.server_banner,
        on.server_tag,
        on.custom_status,
    ];

    let active = SURFACES.into_iter().zip(on);

    active
        .filter_map(|(surface, on)| on.then_some(surface))
        .collect()
}

/// Whether profiles are read in a server at all.
fn is_reading(settings: &GuildSettings) -> bool {
    let detection = &settings.data.detection;
    detection.enabled && detection.content_analysis.enabled && !active_surfaces(settings).is_empty()
}

/// Gets what a member's profile holds, apart from their custom status.
fn profile_values(member: &Member) -> Values {
    let user = &member.user;
    let text = |value: &Option<Box<str>>| value.as_deref().unwrap_or_default().to_owned();
    let asset = |decoration: &Option<Box<AvatarDecoration>>| {
        decoration
            .as_ref()
            .map(|decoration| decoration.asset.to_string())
    };
    let decorations = [&user.avatar_decoration_data, &member.avatar_decoration_data];
    let decorations: Vec<_> = decorations.into_iter().filter_map(asset).collect();
    let tag = user
        .primary_guild
        .as_ref()
        .filter(|tag| tag.identity_enabled == Some(true));
    let tag = tag.and_then(|tag| {
        let name = tag.tag.as_deref().filter(|name| !name.is_empty())?;
        let guild_id = tag.identity_guild_id.map(|id| id.to_string());
        let badge = tag.badge.as_deref().unwrap_or_default();
        Some(format!("{name}\n{badge}\n{}", guild_id.unwrap_or_default()))
    });

    let mut values = Values::from([
        ("username", user.username.to_string()),
        ("display_name", text(&user.global_name)),
        ("nickname", text(&member.nick)),
        ("avatar", text(&user.avatar)),
        ("server_avatar", text(&member.avatar)),
        ("avatar_decoration", decorations.join(",")),
        ("server_banner", text(&member.banner)),
        ("server_tag", tag.unwrap_or_default()),
    ]);

    if let Some(banner) = &user.banner {
        values.insert(BANNER, banner.to_string());
    }

    values
}

/// Hashes values with a secret, so what's stored says nothing about what someone is called.
struct Hasher {
    key: Hmac<Sha256>,
    /// Tells hashes made with another key apart.
    key_id: String,
}

impl Hasher {
    fn new(key: &str) -> Option<Self> {
        let key = Hmac::<Sha256>::new_from_slice(key.as_bytes()).ok()?;
        let id = key
            .clone()
            .chain_update("repaint.account.key")
            .finalize()
            .into_bytes();
        let key_id = id
            .iter()
            .take(8)
            .map(|byte| format!("{byte:02x}"))
            .collect();

        Some(Self { key, key_id })
    }

    /// Hashes a value. The same one has another hash in every server.
    fn hash(&self, guild_id: GuildId, value: &str) -> String {
        let hash = self
            .key
            .clone()
            .chain_update(format!("{guild_id}\0{value}"));
        let mut hash = BASE64_URL_SAFE_NO_PAD.encode(hash.finalize().into_bytes());
        hash.truncate(22);
        hash
    }

    fn profile(&self, guild_id: GuildId, values: &Values, surfaces: &[Surface]) -> Hashes {
        let known = surfaces.iter().filter_map(|surface| {
            let value = values.get(surface)?;
            let hash = if value.is_empty() {
                String::new()
            } else {
                self.hash(guild_id, value)
            };
            Some((*surface, hash))
        });

        known.collect()
    }
}

/// What's different in a profile.
struct Compared {
    /// Those that hold something else than before. One that wasn't known isn't a change.
    changed: Vec<Surface>,
    /// What's known now.
    next: Hashes,
    is_new: bool,
}

/// Compares what a profile held with what it holds now. One that was emptied keeps its hash, so
/// putting the same back isn't a change.
fn compare(kept: &Hashes, now: &Hashes) -> Compared {
    let mut compared = Compared {
        changed: Vec::new(),
        next: kept.clone(),
        is_new: false,
    };
    for (surface, hash) in SURFACES
        .iter()
        .filter_map(|surface| now.get_key_value(surface))
    {
        let before = kept.get(surface);
        if before == Some(hash) || (before.is_some() && hash.is_empty()) {
            continue;
        }

        if before.is_some() {
            compared.changed.push(surface);
        }

        compared.next.insert(surface, hash.clone());
        compared.is_new = true;
    }

    compared
}

// What of a profile can be scanned.

struct Found<What> {
    surface: Surface,
    hash: String,
    what: What,
}

/// Gets the written parts of what changed, each on a line that says what it is.
fn found_texts(
    hasher: &Hasher,
    guild_id: GuildId,
    surfaces: &[Surface],
    values: &Values,
) -> Vec<Found<String>> {
    let labels = [
        ("username", "Username"),
        ("display_name", "Display name"),
        ("nickname", "Nickname"),
        ("server_tag", "Server tag"),
        (STATUS, "Custom status"),
    ];

    let found = labels.iter().filter_map(|(surface, label)| {
        let value = values.get(surface).filter(|_| surfaces.contains(surface))?;
        let mut lines = value.split('\n');
        let first = lines.next().unwrap_or_default();
        let text = match *surface {
            STATUS => {
                let name = lines.next().unwrap_or_default();
                // Discord's own emojis are written as they are.
                let emoji = match lines.next() {
                    Some(id) if !id.is_empty() => format!(":{name}:"),
                    _ => name.to_owned(),
                };
                let parts = [emoji.as_str(), first].into_iter();
                Vec::from_iter(parts.filter(|part| !part.is_empty())).join(" ")
            }
            "server_tag" => first.to_owned(),
            _ => value.clone(),
        };

        (!text.is_empty()).then(|| Found {
            surface,
            hash: hasher.hash(guild_id, &text),
            what: format!("{label}: {text}"),
        })
    });

    found.collect()
}

/// Gets the pictures of what changed, where Discord hosts them.
fn found_pictures(
    hasher: &Hasher,
    (guild_id, member_id): (GuildId, UserId),
    surfaces: &[Surface],
    values: &Values,
) -> Vec<Found<String>> {
    let picture = |path: &str, hash: &str| {
        let extension = if hash.starts_with("a_") { "gif" } else { "png" };
        format!("{path}/{hash}.{extension}?size=1024")
    };
    let of_member = format!("guilds/{guild_id}/users/{member_id}");
    let mut found = Vec::new();
    for surface in surfaces {
        let Some(value) = values.get(surface).filter(|value| !value.is_empty()) else {
            continue;
        };

        let mut lines = value.split('\n').skip(1);
        let mut line = || lines.next().filter(|line| !line.is_empty());
        let mut add = |id: &str, path: String| {
            found.push(Found {
                surface,
                hash: hasher.hash(guild_id, &format!("image:{id}")),
                what: format!("https://cdn.discordapp.com/{path}"),
            });
        };

        match *surface {
            "avatar" => add(value, picture(&format!("avatars/{member_id}"), value)),
            "server_avatar" => add(value, picture(&format!("{of_member}/avatars"), value)),
            BANNER => add(value, picture(&format!("banners/{member_id}"), value)),
            "server_banner" => add(value, picture(&format!("{of_member}/banners"), value)),
            "avatar_decoration" => {
                for asset in value.split(',') {
                    add(asset, format!("avatar-decoration-presets/{asset}.png"));
                }
            }
            "server_tag" => {
                if let (Some(badge), Some(guild)) = (line(), line()) {
                    add(badge, format!("guild-tag-badges/{guild}/{badge}.png"));
                }
            }
            STATUS => {
                let (_, id, moves) = (line(), line(), line());
                if let Some(id) = id {
                    let extension = if moves.is_some() { "gif" } else { "png" };
                    add(id, format!("emojis/{id}.{extension}?size=128"));
                }
            }
            _ => {}
        }
    }

    found
}

/// Describes what's read together, or nothing when nothing is left.
fn reading<What>(
    hasher: &Hasher,
    guild_id: GuildId,
    found: &[Found<What>],
    whole: &str,
) -> ProfileReading {
    let mut surfaces: Vec<_> = found.iter().map(|found| found.surface).collect();
    surfaces.dedup();
    ProfileReading {
        surfaces,
        key: hasher.hash(guild_id, whole),
        values: found.iter().map(|found| found.hash.clone()).collect(),
    }
}

// Members' changes, as they happen.

/// Someone whose banner has to be asked for, since Discord's events leave it out.
struct BannerFetch {
    is_join: bool,
    roles: Vec<RoleId>,
}

/// The most members of a server whose banner waits to be fetched.
const MAX_BANNERS: usize = 1_000;

/// Banners to fetch. Servers take turns.
#[derive(Default)]
struct Banners(VecDeque<(GuildId, IndexMap<UserId, BannerFetch>)>);

impl Banners {
    /// # Returns
    ///
    /// Whether there was room for it.
    fn add(&mut self, guild_id: GuildId, id: UserId, mut fetch: BannerFetch) -> bool {
        let known = self.0.iter().position(|(server, _)| *server == guild_id);
        let index = known.unwrap_or_else(|| {
            self.0.push_back((guild_id, IndexMap::new()));
            self.0.len() - 1
        });
        let waiting = &mut self.0[index].1;
        match waiting.get(&id) {
            Some(held) => fetch.is_join |= held.is_join,
            None if waiting.len() >= MAX_BANNERS => return false,
            None => {}
        }

        waiting.insert(id, fetch);

        true
    }

    fn next(
        &mut self,
        is_held: impl Fn(GuildId) -> bool,
    ) -> Option<(GuildId, UserId, BannerFetch)> {
        let index = self.0.iter().position(|(server, _)| !is_held(*server))?;
        let (guild_id, mut waiting) = self.0.remove(index)?;
        let (id, fetch) = waiting.shift_remove_index(0)?;
        // To the back of the line, while it still has anyone.
        if !waiting.is_empty() {
            self.0.push_back((guild_id, waiting));
        }
        Some((guild_id, id, fetch))
    }
}

/// Servers whose profiles are read or forgotten next.
#[derive(Default)]
struct Listed {
    at: Option<Instant>,
    unread: VecDeque<GuildId>,
    cleared: VecDeque<GuildId>,
}

pub struct Accounts {
    hasher: Option<Hasher>,
    held: Mutex<Bounded<(GuildId, UserId), Hashes>>,
    /// Changes of one member are taken in one after the other.
    turns: Lines<(GuildId, UserId)>,
    waiting: AtomicUsize,
    running: Semaphore,
    banners: Mutex<Banners>,
    listed: Mutex<Listed>,
    /// How many fingerprints each server has, and since when that's known.
    counts: Mutex<HashMap<GuildId, (i64, Instant)>>,
    statuses: Statuses,
}

impl Accounts {
    /// # Errors
    ///
    /// Says what's wrong with the environment.
    pub fn from_environment() -> Result<Self, String> {
        let key = environment::text("ACCOUNT_HASH_KEY");
        if key.as_ref().is_some_and(|key| key.chars().count() < 32) {
            return Err("ACCOUNT_HASH_KEY must have at least 32 characters.".to_owned());
        }

        Ok(Self {
            hasher: key.as_deref().and_then(Hasher::new),
            held: Mutex::new(Bounded::new(MAX_HELD)),
            turns: Lines::default(),
            waiting: AtomicUsize::new(0),
            running: Semaphore::new(MAX_RUNNING),
            banners: Mutex::default(),
            listed: Mutex::default(),
            counts: Mutex::default(),
            statuses: Statuses {
                namespace: environment::namespace()?,
                held: Mutex::default(),
                lookups: Mutex::default(),
                unread: Mutex::default(),
                said: tokio::sync::Mutex::default(),
            },
        })
    }

    pub fn has_key(&self) -> bool {
        self.hasher.is_some()
    }
}

/// Why something about a profile wasn't kept.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Refusal {
    Limit,
    Storage,
}

struct NewName {
    member_id: UserId,
    surface: Surface,
    value: String,
    hash: String,
}

/// Combines what's kept of a member with what's known now.
type Merge = fn(&Hashes, Hashes) -> Hashes;

/// An update carries no status, so the one kept stays.
fn keep_status(held: &Hashes, mut given: Hashes) -> Hashes {
    if let Some(status) = held.get(STATUS) {
        given.insert(STATUS, status.clone());
    }
    given
}

/// What a member's own events wrote meanwhile is newer than a list.
fn prefer_held(held: &Hashes, mut given: Hashes) -> Hashes {
    given.extend(held.clone());
    given
}

fn prefer_given(held: &Hashes, given: Hashes) -> Hashes {
    let mut next = held.clone();
    next.extend(given);
    next
}

fn replace(_: &Hashes, given: Hashes) -> Hashes {
    given
}

impl App {
    /// Takes in a member who joined or changed, without anything waiting for it.
    pub fn profile_seen(
        self: &Arc<Self>,
        guild_id: GuildId,
        before: Option<&Arc<Member>>,
        member: &Arc<Member>,
        is_join: bool,
    ) {
        let app = Arc::clone(self);
        let before = before.cloned();
        let member = Arc::clone(member);
        self.in_turn(guild_id, member.id(), async move {
            let settings = app.settings.guild(guild_id).await?;
            app.observe_profile(&settings, before.as_deref(), &member, is_join)
                .await
        });
    }

    pub fn profile_left(self: &Arc<Self>, guild_id: GuildId, id: UserId) {
        let statuses = &self.detecting.accounts.statuses;
        lock(&statuses.held).remove(&(guild_id, id));
        lock(&statuses.lookups).shift_remove(&(guild_id, id));
        let app = Arc::clone(self);
        self.in_turn(guild_id, id, async move {
            let settings = app.settings.guild(guild_id).await?;
            lock(&app.detecting.accounts.held).remove(&(guild_id, id));
            if active_surfaces(&settings).is_empty() {
                return Ok(());
            }
            app.remove_fingerprint(&settings, id).await
        });
    }

    /// Runs something about a member after what came before it. Past the most waiting, a change is
    /// left for their next one.
    fn in_turn(
        self: &Arc<Self>,
        guild_id: GuildId,
        id: UserId,
        work: impl Future<Output = Result<(), Failure>> + Send + 'static,
    ) {
        let accounts = &self.detecting.accounts;
        if !accounts.has_key() || accounts.waiting.load(Ordering::Relaxed) >= MAX_WAITING {
            return;
        }

        accounts.waiting.fetch_add(1, Ordering::Relaxed);
        let mut turn = accounts.turns.join((guild_id, id));
        let app = Arc::clone(self);
        self.in_background(guild_id, OPERATION, async move {
            turn.come().await;
            let accounts = &app.detecting.accounts;
            let permit = accounts.running.acquire().await;
            accounts.waiting.fetch_sub(1, Ordering::Relaxed);
            let result = work.await;
            drop(permit);
            result
        });
    }

    /// Compares a member's profile with what was kept of it, and has what's new scanned.
    async fn observe_profile(
        self: &Arc<Self>,
        settings: &Arc<GuildSettings>,
        before: Option<&Member>,
        member: &Member,
        is_join: bool,
    ) -> Result<(), Failure> {
        let accounts = &self.detecting.accounts;
        let Some(hasher) = &accounts.hasher else {
            return Ok(());
        };
        if member.user.bot || !is_reading(settings) {
            return Ok(());
        }

        let guild_id = settings.id;
        let id = member.id();

        // A member's profile holds no custom status; those arrive as presences.
        let mut surfaces = active_surfaces(settings);
        let count = surfaces.len();
        surfaces.retain(|surface| *surface != STATUS);

        // A joiner starts with none, so the first one they take is new.
        let starts_status = is_join && surfaces.len() < count;
        if surfaces.is_empty() && !starts_status {
            return Ok(());
        }

        let values = profile_values(member);
        let now = hasher.profile(guild_id, &values, &surfaces);
        let before = before.map(profile_values);
        let was = before
            .as_ref()
            .map(|before| hasher.profile(guild_id, before, &surfaces));

        // A banner Discord didn't send is only worth fetching when something of theirs changed.
        let is_touched = before.is_some_and(|before| before != values);
        let wants_banner =
            surfaces.contains(&BANNER) && !values.contains_key(BANNER) && reads_pictures(settings);

        // Most updates are of roles and the like, and need nothing read.
        let is_same = was.as_ref().is_some_and(|was| !compare(was, &now).is_new);
        if !is_join && is_same && !(wants_banner && is_touched) {
            return Ok(());
        }

        let kept = if is_join {
            None
        } else {
            self.fingerprint(hasher, guild_id, id).await?
        };
        let baseline = match (&was, &kept) {
            (None, None) => None,
            (was, kept) => {
                let mut baseline = was.clone().unwrap_or_default();
                baseline.extend(kept.clone().unwrap_or_default());
                Some(baseline)
            }
        };

        let compared = baseline.map(|baseline| compare(&baseline, &now));
        let is_new = compared.as_ref().is_some_and(|compared| compared.is_new);
        let changed = match &compared {
            _ if is_join => {
                let holds =
                    |surface: &Surface| now.get(surface).is_some_and(|hash| !hash.is_empty());
                surfaces.into_iter().filter(holds).collect()
            }
            Some(compared) => compared.changed.clone(),
            None => Vec::new(),
        };

        let mut next = compared.map_or(now, |compared| compared.next);
        if starts_status {
            next.insert(STATUS, String::new());
        }

        let immune = &settings.data.detection.content_analysis.immune_roles;
        let is_left_out = member.roles.iter().any(|role| names(immune, *role));
        let names: Vec<_> = NAMES
            .into_iter()
            .filter(|name| changed.contains(name) && !is_left_out)
            .filter_map(|surface| {
                let value = values.get(surface).filter(|value| !value.is_empty())?;
                Some(NewName {
                    member_id: id,
                    surface,
                    value: value.clone(),
                    hash: hasher.hash(guild_id, value),
                })
            })
            .collect();

        if let (Some(kept), false) = (kept, is_new) {
            lock(&accounts.held).insert((guild_id, id), kept);
        } else {
            // A joiner starts afresh.
            let merge: Merge = if is_join { replace } else { keep_status };
            self.keep_profile(settings, id, next, merge).await?;
        }

        self.keep_names(settings, names).await?;

        if wants_banner && (is_join || is_touched || !changed.is_empty()) && !is_left_out {
            let fetch = BannerFetch {
                is_join,
                roles: member.roles.to_vec(),
            };
            let is_queued = lock(&accounts.banners).add(guild_id, id, fetch);
            if !is_queued {
                self.miss_pictures(settings, id, DetectionGapReason::OverBudget)
                    .await?;
            }
        }

        if changed.is_empty() || is_left_out {
            return Ok(());
        }

        self.scan_profile(settings, (id, member.roles.to_vec()), &changed, &values)
            .await
    }

    async fn keep_profile(
        &self,
        settings: &Arc<GuildSettings>,
        id: UserId,
        hashes: Hashes,
        merge: Merge,
    ) -> Result<(), Failure> {
        let written = vec![(id, hashes.clone())];
        match self.write_fingerprints(settings, written, merge).await? {
            Some(refusal) => self.report_full(settings.id, refusal),
            None => lock(&self.detecting.accounts.held).insert((settings.id, id), hashes),
        }
        Ok(())
    }

    /// Has what's new in a profile scanned, apart from what was withheld before.
    async fn scan_profile(
        self: &Arc<Self>,
        settings: &Arc<GuildSettings>,
        (id, roles): (UserId, Vec<RoleId>),
        surfaces: &[Surface],
        values: &Values,
    ) -> Result<(), Failure> {
        let Some(hasher) = &self.detecting.accounts.hasher else {
            return Ok(());
        };

        let guild_id = settings.id;
        let mut texts = found_texts(hasher, guild_id, surfaces, values);
        self.drop_withheld(guild_id, &mut texts).await?;

        if !texts.is_empty() {
            let lines: Vec<_> = texts.iter().map(|found| found.what.as_str()).collect();
            let text = lines.join("\n");
            let reading = reading(hasher, guild_id, &texts, &text);
            self.scan_profile_text(settings, (id, roles.clone()), reading, text)
                .await?;
        }

        let mut pictures = found_pictures(hasher, (guild_id, id), surfaces, values);
        self.drop_withheld(guild_id, &mut pictures).await?;
        if pictures.is_empty() {
            return Ok(());
        }

        let count = pictures.len();
        pictures.truncate(self.detecting.instance.media.max_items as usize);
        let mut hashes: Vec<_> = pictures.iter().map(|found| found.hash.as_str()).collect();
        hashes.sort_unstable();

        let whole = format!("images:{}", hashes.join(","));
        let reading = reading(hasher, guild_id, &pictures, &whole);
        let unread = count - pictures.len();
        let urls = pictures.into_iter().map(|found| found.what).collect();

        self.scan_profile_pictures(settings, (id, roles), reading, urls, unread)
            .await
    }

    async fn drop_withheld<What>(
        &self,
        guild_id: GuildId,
        found: &mut Vec<Found<What>>,
    ) -> Result<(), Failure> {
        if found.is_empty() {
            return Ok(());
        }
        let hashes: Vec<_> = found.iter().map(|found| found.hash.clone()).collect();
        let mut connection = self.database.get().await?;
        let withheld = queries::withheld(&mut connection, guild_id, &hashes).await?;
        found.retain(|found| !withheld.contains(&found.hash));
        Ok(())
    }

    /// Remembers the values of a profile that was withheld, so they're never read or kept again.
    pub fn remember_withheld(self: &Arc<Self>, job: &Job) {
        let Some(profile) = job.profile() else {
            return;
        };

        let app = Arc::clone(self);
        let guild_id = job.guild_id;
        let hashes: HashSet<_> = profile.values.iter().cloned().collect();
        let operation = "Could not withhold what a member's profile holds.";
        self.in_background(guild_id, operation, async move {
            let settings = app.settings.guild(guild_id).await?;
            app.withhold_values(&settings, Vec::from_iter(hashes)).await
        });
    }

    fn report_full(&self, guild_id: GuildId, refusal: Refusal) {
        let problem = match refusal {
            Refusal::Limit => Problem::DetectionAccountFingerprints,
            Refusal::Storage => Problem::DetectionStorageLow,
        };
        let operation = "Keep what a member's profile holds.";
        self.errors
            .record(Report::new(guild_id, problem, operation));
    }

    /// Notes that a member's pictures weren't looked at.
    async fn miss_pictures(
        self: &Arc<Self>,
        settings: &Arc<GuildSettings>,
        id: UserId,
        reason: DetectionGapReason,
    ) -> Result<(), Failure> {
        let gap = NewGap {
            input: "account_images".to_owned(),
            reason,
            subject: member_subject(id),
            observed_at: None,
        };
        self.submit_gaps(settings, vec![gap]).await
    }
}

/// Whether anything is asked about profile pictures.
fn reads_pictures(settings: &GuildSettings) -> bool {
    let limit = settings.limit(Limit::CustomSignals) as usize;
    !settings.data.detection.account_signals(limit).is_empty()
}

// Reading the profiles of everyone who was there already, and banners.

/// How far a server's members were read.
#[derive(Clone, Debug, PartialEq, Eq)]
struct Sweep {
    key_id: String,
    /// The surfaces that are known of every member.
    taken: Vec<String>,
    /// Those that are being read.
    reading: Vec<String>,
    /// The last member who was read.
    cursor: String,
    started_at: Timestamp,
    finished_at: Option<Timestamp>,
}

/// What to do about a server's members.
struct SweepPlan {
    sweep: Sweep,
    /// Surfaces that are no longer read.
    dropped: Vec<String>,
    /// Whether the plan has to be saved, since it isn't what was going on.
    is_new: bool,
}

fn is_same(first: &[String], second: &[String]) -> bool {
    first.len() == second.len() && first.iter().all(|entry| second.contains(entry))
}

/// Decides what's read next, from what was read before. Nothing is when `reading` is empty.
fn plan_sweep(
    kept: Option<Sweep>,
    surfaces: &[Surface],
    key_id: &str,
    now: Timestamp,
) -> SweepPlan {
    let known = kept.filter(|kept| kept.key_id == key_id);
    let is_on = |surface: &String| surfaces.contains(&surface.as_str());
    let held: HashSet<_> = known
        .iter()
        .flat_map(|known| known.taken.iter().chain(&known.reading))
        .filter(|surface| !is_on(surface))
        .cloned()
        .collect();

    let dropped = Vec::from_iter(held);
    let mut taken: Vec<_> = known
        .iter()
        .flat_map(|known| &known.taken)
        .filter(|surface| is_on(surface))
        .cloned()
        .collect();

    // A member list holds no custom statuses, so there are none to read for that surface.
    if surfaces.contains(&STATUS) && !taken.iter().any(|surface| surface == STATUS) {
        taken.push(STATUS.to_owned());
    }

    let missing: Vec<_> = surfaces
        .iter()
        .map(|surface| (*surface).to_owned())
        .filter(|surface| !taken.contains(surface))
        .collect();
    if let Some(known) = &known
        && !missing.is_empty()
        && is_same(&known.reading, &missing)
    {
        let sweep = Sweep {
            taken,
            reading: missing,
            ..known.clone()
        };
        return SweepPlan {
            sweep,
            dropped,
            is_new: false,
        };
    }

    let is_settled = known.as_ref().is_some_and(|known| {
        missing.is_empty() && known.reading.is_empty() && is_same(&known.taken, &taken)
    });

    SweepPlan {
        is_new: !is_settled || !dropped.is_empty(),
        sweep: Sweep {
            key_id: key_id.to_owned(),
            taken,
            finished_at: missing.is_empty().then_some(now),
            reading: missing,
            cursor: "0".to_owned(),
            started_at: now,
        },
        dropped,
    }
}

impl App {
    /// Goes on reading the profiles of members who were there before, and fetches a banner.
    pub async fn tick_accounts(self: &Arc<Self>) -> Result<(), Failure> {
        let accounts = &self.detecting.accounts;
        let Some(hasher) = &accounts.hasher else {
            return Ok(());
        };

        let listed_at = lock(&accounts.listed).at;
        if listed_at.is_none_or(|at| at.elapsed() >= LISTED_EVERY) {
            self.list_accounts().await?;
        }

        let cleared = lock(&accounts.listed).cleared.pop_front();
        if let Some(guild_id) = cleared {
            let settings = self.settings.guild(guild_id).await?;
            if self.clear_fingerprints(&settings).await? {
                lock(&accounts.listed).cleared.push_back(guild_id);
            }
        }

        let unread = lock(&accounts.listed).unread.pop_front();
        if let Some(guild_id) = unread {
            let settings = self.settings.guild(guild_id).await?;
            // To the back of the line, so one large server doesn't hold the rest up.
            if is_reading(&settings) && !self.read_members(hasher, &settings).await? {
                lock(&accounts.listed).unread.push_back(guild_id);
            }
        }

        self.fetch_banner().await
    }

    /// Looks for servers whose profiles are to be read, or forgotten.
    async fn list_accounts(&self) -> Result<(), Failure> {
        let listed = &self.detecting.accounts.listed;
        lock(listed).at = Some(Instant::now());
        let guild_ids = self.cache.guild_ids();

        let mut connection = self.database.get().await?;
        let started = queries::swept(&mut connection, &guild_ids).await?;
        drop(connection);

        let mut unread = VecDeque::new();
        let mut cleared = VecDeque::new();
        for guild_id in guild_ids {
            let settings = self.settings.guild(guild_id).await?;
            // Scanning switched off for a while keeps what was taken; no surface keeps nothing.
            if is_reading(&settings) {
                unread.push_back(guild_id);
            } else if started.contains(&guild_id) && active_surfaces(&settings).is_empty() {
                cleared.push_back(guild_id);
            }
        }

        let mut listed = lock(listed);
        listed.unread = unread;
        listed.cleared = cleared;

        Ok(())
    }

    /// Reads one page of a server's members.
    ///
    /// # Returns
    ///
    /// Whether nothing is left to read.
    async fn read_members(
        &self,
        hasher: &Hasher,
        settings: &Arc<GuildSettings>,
    ) -> Result<bool, Failure> {
        let guild_id = settings.id;
        let surfaces = active_surfaces(settings);

        let mut connection = self.database.get().await?;
        let kept = queries::sweep(&mut connection, guild_id).await?;
        drop(connection);

        let plan = plan_sweep(kept, &surfaces, &hasher.key_id, Timestamp::now());
        for surface in &plan.dropped {
            while self.forget_surface(settings, surface).await? {}
        }

        let mut sweep = plan.sweep;
        if plan.is_new {
            self.save_sweep(guild_id, &sweep).await?;
        }

        if sweep.reading.is_empty() {
            return Ok(true);
        }
        if self.has_join_wave(guild_id) || !self.take_account_request().await {
            return Ok(false);
        }

        let members = self
            .discord
            .members(guild_id, &sweep.cursor, MEMBER_PAGE)
            .await?;
        let mut reading = surfaces;
        reading.retain(|surface| sweep.reading.iter().any(|name| name == surface));
        let people = members.iter().filter(|member| !member.user.bot);
        let fingerprints: Vec<_> = people
            .map(|member| {
                let values = profile_values(member);
                let hashes = hasher.profile(guild_id, &values, &reading);
                (member.id(), hashes)
            })
            .collect();

        let refusal = if fingerprints.is_empty() {
            None
        } else {
            self.write_fingerprints(settings, fingerprints, prefer_held)
                .await?
        };

        if let Some(refusal) = refusal {
            self.report_full(guild_id, refusal);
        }

        if let Some(last) = members.last() {
            sweep.cursor = last.id().to_string();
        }

        let is_last = members.len() < MEMBER_PAGE || refusal.is_some();
        if is_last {
            let read = mem::take(&mut sweep.reading);
            sweep.taken.extend(read);
            sweep.finished_at = Some(Timestamp::now());
        }

        self.save_sweep(guild_id, &sweep).await?;

        Ok(is_last)
    }

    async fn save_sweep(&self, guild_id: GuildId, sweep: &Sweep) -> Result<(), Failure> {
        let mut connection = self.database.get().await?;
        Ok(queries::save_sweep(&mut connection, guild_id, sweep).await?)
    }

    /// Whether many are joining right now, who go first.
    fn has_join_wave(&self, guild_id: GuildId) -> bool {
        self.has_peak(guild_id, PeakKind::JoinWave)
    }

    /// Takes one of this second's requests to Discord, if any are left.
    async fn take_account_request(&self) -> bool {
        let second = Timestamp::now().as_second();
        let key = format!("repaint:detection:account:requests:{second}");
        match self.count_key(key, 5_000).await {
            Ok(used) => used <= REQUESTS_PER_SECOND,
            Err(failure) => {
                let operation = "Could not count a request for account content.";
                self.report(&failure, operation, Place::default());
                false
            }
        }
    }

    async fn fetch_banner(self: &Arc<Self>) -> Result<(), Failure> {
        let banners = &self.detecting.accounts.banners;
        if lock(banners).0.is_empty() || !self.take_account_request().await {
            return Ok(());
        }

        let next = lock(banners).next(|guild_id| self.has_join_wave(guild_id));
        if let Some((guild_id, id, fetch)) = next {
            let app = Arc::clone(self);
            self.in_turn(guild_id, id, async move {
                app.read_banner(guild_id, id, fetch).await
            });
        }

        Ok(())
    }

    async fn read_banner(
        self: &Arc<Self>,
        guild_id: GuildId,
        id: UserId,
        fetch: BannerFetch,
    ) -> Result<(), Failure> {
        let settings = self.settings.guild(guild_id).await?;
        let surfaces = &settings.data.detection.account_content.surfaces;
        let (Some(hasher), true) = (
            &self.detecting.accounts.hasher,
            is_reading(&settings) && surfaces.banner && reads_pictures(&settings),
        ) else {
            return Ok(());
        };

        let user = match self.discord.fresh_user(id).await {
            Ok(Some(user)) => user,
            found => {
                let reason = DetectionGapReason::Unavailable;
                self.miss_pictures(&settings, id, reason).await?;
                found?;
                return Ok(());
            }
        };

        let banner = user.banner.as_deref().unwrap_or_default().to_owned();
        let has_banner = !banner.is_empty();
        let values = Values::from([(BANNER, banner)]);
        let now = hasher.profile(guild_id, &values, &[BANNER]);

        let mut connection = self.database.get().await?;
        let kept = queries::fingerprint(&mut connection, guild_id, id, &hasher.key_id).await?;
        drop(connection);

        let compared = compare(&kept.unwrap_or_default(), &now);
        let is_new = if fetch.is_join {
            has_banner
        } else {
            !compared.changed.is_empty()
        };
        if compared.is_new {
            self.keep_profile(&settings, id, compared.next, replace)
                .await?;
        }

        if !is_new {
            return Ok(());
        }

        self.scan_profile(&settings, (id, fetch.roles), &[BANNER], &values)
            .await
    }
}

// Custom statuses. They arrive with presences, where the relay passes those on.

/// How long a status has to last before it's read, so one that's being typed isn't.
const STATUS_HELD_FOR: Duration = Duration::from_secs(60);
const MAX_HELD_STATUSES: usize = 10_000;

/// How many statuses are compared in a second, and how many of them at once.
const COMPARED: usize = 500;
const COMPARED_AT_ONCE: usize = 4;

/// The most members looked up for their status.
const MAX_LOOKUPS: usize = 1_000;

/// How often the relay is told which servers read statuses, and how long that counts.
const SAID_EVERY: Duration = Duration::from_secs(30);
const SAID_FOR: i64 = 90_000;

/// How many days' counts of unread statuses are shown, and how long they're kept.
const DAYS_SHOWN: i64 = 14;
const COUNTS_KEPT: i64 = 15 * 86_400;

const STATUS_OPERATION: &str = "Could not read a member's custom status.";

#[derive(Clone, Debug)]
struct Status {
    value: String,
    /// Whether the relay saw it change, rather than seeing it first.
    is_change: bool,
}

#[derive(Default)]
struct Said {
    at: Option<Instant>,
    listed: HashSet<GuildId>,
}

struct Statuses {
    namespace: String,
    /// Each with the time since when it's held.
    held: Mutex<HashMap<(GuildId, UserId), (Instant, Status)>>,
    /// Statuses of members who have to be looked up first.
    lookups: Mutex<IndexMap<(GuildId, UserId), Status>>,
    /// How many statuses weren't read in each server since that was last written.
    unread: Mutex<HashMap<GuildId, i64>>,
    said: tokio::sync::Mutex<Said>,
}

/// A presence, cut down by the relay to the custom status.
#[derive(Deserialize)]
pub struct Presence {
    guild_id: GuildId,
    user: PresentUser,
    #[serde(default)]
    activities: Vec<Activity>,
}

#[derive(Deserialize)]
struct PresentUser {
    id: UserId,
}

#[derive(Deserialize)]
struct Activity {
    id: Option<String>,
    #[serde(rename = "type")]
    kind: u8,
    state: Option<String>,
    emoji: Option<StatusEmoji>,
}

#[derive(Deserialize)]
struct StatusEmoji {
    id: Option<String>,
    name: Option<String>,
    #[serde(default)]
    animated: bool,
}

impl Activity {
    /// Writes what it says on one line, and its emoji's name, ID and whether it moves on others.
    fn value(&self) -> String {
        let words = self.state.as_deref().unwrap_or_default();
        let words = trim(words)
            .split(is_whitespace)
            .filter(|word| !word.is_empty());
        let text = Vec::from_iter(words).join(" ");
        let emoji = self.emoji.as_ref();
        let name = emoji
            .and_then(|emoji| emoji.name.as_deref())
            .unwrap_or_default();
        if text.is_empty() && name.is_empty() {
            return String::new();
        }

        let id = emoji
            .and_then(|emoji| emoji.id.as_deref())
            .unwrap_or_default();
        let moves = if emoji.is_some_and(|emoji| emoji.animated) {
            "a"
        } else {
            ""
        };

        [text.as_str(), name, id, moves].join("\n")
    }
}

impl Statuses {
    fn leave_unread(&self, guild_id: GuildId) {
        *lock(&self.unread).entry(guild_id).or_default() += 1;
    }

    /// Takes the statuses that lasted long enough, longest first.
    fn due(&self) -> Vec<((GuildId, UserId), Status)> {
        let mut held = lock(&self.held);
        let mut due: Vec<_> = held
            .iter()
            .filter(|(_, (since, _))| since.elapsed() >= STATUS_HELD_FOR)
            .map(|(member, (since, _))| (*since, *member))
            .collect();
        due.sort_unstable_by_key(|(since, _)| *since);
        due.truncate(COMPARED);
        let taken = due.into_iter().filter_map(|(_, member)| {
            let (_, status) = held.remove(&member)?;
            Some((member, status))
        });

        taken.collect()
    }

    /// Adds counts of unread statuses to the day's.
    fn count_unread(&self, pipeline: &mut redis::Pipeline, unread: &HashMap<GuildId, i64>) {
        if unread.is_empty() {
            return;
        }

        let key = self.day_key(Timestamp::now());
        for (guild_id, count) in unread {
            let change = pipeline.cmd("HINCRBY").arg(&key);
            change.arg(guild_id.to_string()).arg(*count).ignore();
        }

        let change = pipeline.cmd("EXPIRE").arg(&key);
        change.arg(COUNTS_KEPT).ignore();
    }

    fn day_key(&self, at: Timestamp) -> String {
        format!("{}:statuses:dropped:{}", self.namespace, utc_day(at))
    }
}

impl App {
    /// Holds a status that was set until it has lasted a while.
    pub fn presence_changed(&self, presence: &Presence) {
        const CUSTOM: u8 = 4;

        if !self.detecting.instance.statuses {
            return;
        }

        let statuses = &self.detecting.accounts.statuses;
        let member = (presence.guild_id, presence.user.id);
        let activity = presence
            .activities
            .iter()
            .find(|entry| entry.kind == CUSTOM);
        let value = activity.map(Activity::value).unwrap_or_default();

        // What waited for this member's earlier status is done with.
        let mut lookups = lock(&statuses.lookups);
        if lookups
            .get(&member)
            .is_some_and(|waiting| waiting.value != value)
        {
            lookups.shift_remove(&member);
        }
        drop(lookups);

        let mut held = lock(&statuses.held);
        if value.is_empty() {
            held.remove(&member);
            return;
        }

        let waiting = held.get(&member);
        if waiting.is_none() && held.len() >= MAX_HELD_STATUSES {
            return statuses.leave_unread(presence.guild_id);
        }

        let is_change = activity.is_some_and(|activity| activity.id.as_deref() == Some("changed"));
        let since = match waiting {
            Some((since, status)) if status.value == value => *since,
            _ => Instant::now(),
        };
        let status = Status {
            is_change: is_change || waiting.is_some_and(|(_, status)| status.is_change),
            value,
        };
        held.insert(member, (since, status));
    }

    /// Reads the statuses that lasted long enough, and tells the relay where they're read.
    pub async fn tick_statuses(self: &Arc<Self>) -> Result<(), Failure> {
        if !self.detecting.instance.statuses {
            return Ok(());
        }

        self.say_statuses().await?;
        let statuses = &self.detecting.accounts.statuses;
        let compared = stream::iter(statuses.due()).for_each_concurrent(
            COMPARED_AT_ONCE,
            |(member, status)| async move {
                if let Err(failure) = self.compare_status(member, status).await {
                    self.report(&failure, STATUS_OPERATION, Place::server(member.0));
                }
            },
        );

        compared.await;

        loop {
            if lock(&statuses.lookups).is_empty() || !self.take_account_request().await {
                return Ok(());
            }

            let next = lock(&statuses.lookups).shift_remove_index(0);
            let Some((member, status)) = next else {
                return Ok(());
            };

            if let Err(failure) = self.read_status(member, &status).await {
                self.report(&failure, STATUS_OPERATION, Place::server(member.0));
                statuses.leave_unread(member.0);
            }
        }
    }

    fn reads_statuses(&self, settings: &GuildSettings) -> bool {
        self.detecting.instance.statuses
            && is_reading(settings)
            && settings
                .data
                .detection
                .account_content
                .surfaces
                .custom_status
            && self.reads_profiles(settings)
    }

    /// Compares a status with the one that was kept.
    async fn compare_status(
        self: &Arc<Self>,
        member: (GuildId, UserId),
        status: Status,
    ) -> Result<(), Failure> {
        let (guild_id, id) = member;
        let settings = self.settings.guild(guild_id).await?;
        let accounts = &self.detecting.accounts;
        let Some(hasher) = &accounts.hasher else {
            return Ok(());
        };
        if !self.reads_statuses(&settings) {
            return Ok(());
        }

        let hash = hasher.hash(guild_id, &status.value);

        let mut connection = self.database.get().await?;
        let kept = queries::fingerprint(&mut connection, guild_id, id, &hasher.key_id).await?;
        drop(connection);

        let before = kept.and_then(|mut kept| kept.remove(STATUS));
        if before.as_ref() == Some(&hash) {
            return Ok(());
        }

        // One that was already there when Repaint first saw it is only noted.
        if before.is_none() && !status.is_change {
            return self.keep_status(&settings, id, hash).await;
        }
        if self.cache.member(guild_id, id).is_some() {
            return self.read_status(member, &status).await;
        }

        let mut lookups = lock(&accounts.statuses.lookups);
        if !lookups.contains_key(&member) && lookups.len() >= MAX_LOOKUPS {
            accounts.statuses.leave_unread(guild_id);
        } else {
            lookups.insert(member, status);
        }

        Ok(())
    }

    async fn read_status(
        self: &Arc<Self>,
        (guild_id, id): (GuildId, UserId),
        status: &Status,
    ) -> Result<(), Failure> {
        let settings = self.settings.guild(guild_id).await?;
        let Some(hasher) = &self.detecting.accounts.hasher else {
            return Ok(());
        };
        if !self.reads_statuses(&settings) {
            return Ok(());
        }
        let Some(member) = self.discord.member(guild_id, id).await? else {
            return Ok(());
        };
        if member.user.bot {
            return Ok(());
        }

        let hash = hasher.hash(guild_id, &status.value);
        self.keep_status(&settings, id, hash).await?;
        let immune = &settings.data.detection.content_analysis.immune_roles;
        if member.roles.iter().any(|role| names(immune, *role)) {
            return Ok(());
        }

        let values = Values::from([(STATUS, status.value.clone())]);

        self.scan_profile(&settings, (id, member.roles.to_vec()), &[STATUS], &values)
            .await
    }

    async fn keep_status(
        &self,
        settings: &Arc<GuildSettings>,
        id: UserId,
        hash: String,
    ) -> Result<(), Failure> {
        let written = vec![(id, Hashes::from([(STATUS, hash)]))];
        let refusal = self
            .write_fingerprints(settings, written, prefer_given)
            .await?;
        lock(&self.detecting.accounts.held).remove(&(settings.id, id));

        if let Some(refusal) = refusal {
            self.report_full(settings.id, refusal);
        }

        Ok(())
    }

    /// Tells the relay which servers have statuses read, every now and then.
    async fn say_statuses(&self) -> Result<(), Failure> {
        let statuses = &self.detecting.accounts.statuses;
        let mut said = statuses.said.lock().await;
        if said.at.is_some_and(|at| at.elapsed() < SAID_EVERY) {
            return Ok(());
        }

        said.at = Some(Instant::now());
        let mut reading = HashSet::new();
        for guild_id in self.cache.guild_ids() {
            if self.reads_statuses(&*self.settings.guild(guild_id).await?) {
                reading.insert(guild_id);
            }
        }

        let key = format!("{}:statuses:guilds", statuses.namespace);
        let now = Timestamp::now().as_millisecond();
        let unread = mem::take(&mut *lock(&statuses.unread));
        let mut pipeline = redis::pipe();
        for guild_id in &reading {
            let change = pipeline.cmd("ZADD").arg(&key);
            change.arg(now).arg(guild_id.to_string()).ignore();
        }

        for guild_id in said.listed.difference(&reading) {
            let change = pipeline.cmd("ZREM").arg(&key);
            change.arg(guild_id.to_string()).ignore();
        }

        // Servers whose process stopped saying them fall away.
        let change = pipeline.cmd("ZREMRANGEBYSCORE").arg(&key);
        change.arg("-inf").arg(now - SAID_FOR).ignore();
        statuses.count_unread(&mut pipeline, &unread);
        let told = pipeline.query_async::<()>(&mut self.redis.clone()).await;
        if let Err(error) = told {
            let mut counts = lock(&statuses.unread);
            for (guild_id, count) in unread {
                *counts.entry(guild_id).or_default() += count;
            }
            return Err(redis_failed(error));
        }

        said.listed = reading;

        Ok(())
    }

    /// Counts the statuses that are still held as unread, since nothing reads them anymore.
    pub async fn stop_statuses(&self) {
        if !self.detecting.instance.statuses {
            return;
        }

        let statuses = &self.detecting.accounts.statuses;
        let held = mem::take(&mut *lock(&statuses.held));
        let lookups = mem::take(&mut *lock(&statuses.lookups));
        for (guild_id, _) in held.into_keys().chain(lookups.into_keys()) {
            statuses.leave_unread(guild_id);
        }

        let unread = mem::take(&mut *lock(&statuses.unread));
        if unread.is_empty() {
            return;
        }

        let mut pipeline = redis::pipe();
        statuses.count_unread(&mut pipeline, &unread);
        let counted = pipeline.query_async::<()>(&mut self.redis.clone()).await;

        if let Err(error) = counted {
            let operation = "Could not count unread custom statuses.";
            self.report(&redis_failed(error), operation, Place::default());
        }
    }

    /// Whether the relay passes statuses on.
    pub async fn is_relay_reading_statuses(&self) -> Result<bool, Failure> {
        if !self.detecting.instance.statuses {
            return Ok(false);
        }

        let statuses = &self.detecting.accounts.statuses;
        redis::cmd("EXISTS")
            .arg(format!("{}:statuses:relay", statuses.namespace))
            .query_async(&mut self.redis.clone())
            .await
            .map_err(redis_failed)
    }

    /// Gets how many of a server's statuses weren't read in the last two weeks.
    pub async fn unread_statuses(&self, guild_id: GuildId) -> Result<i64, Failure> {
        let statuses = &self.detecting.accounts.statuses;
        let now = Timestamp::now().as_second();
        let mut pipeline = redis::pipe();
        for day in 0..DAYS_SHOWN {
            let at = Timestamp::from_second(now - day * 86_400).unwrap_or_default();
            let read = pipeline.cmd("HGET").arg(statuses.day_key(at));
            read.arg(guild_id.to_string());
        }

        let counts: Vec<Option<i64>> = pipeline
            .query_async(&mut self.redis.clone())
            .await
            .map_err(redis_failed)?;

        Ok(counts.into_iter().flatten().sum())
    }
}

// Keeping it all.

impl App {
    async fn fingerprint(
        &self,
        hasher: &Hasher,
        guild_id: GuildId,
        id: UserId,
    ) -> Result<Option<Hashes>, Failure> {
        let held = lock(&self.detecting.accounts.held)
            .get(&(guild_id, id))
            .cloned();
        if held.is_some() {
            return Ok(held);
        }
        let mut connection = self.database.get().await?;
        Ok(queries::fingerprint(&mut connection, guild_id, id, &hasher.key_id).await?)
    }

    /// Keeps what members' profiles hold, as far as there's room.
    async fn write_fingerprints(
        &self,
        settings: &Arc<GuildSettings>,
        fingerprints: Vec<(UserId, Hashes)>,
        merge: Merge,
    ) -> Result<Option<Refusal>, Failure> {
        let accounts = &self.detecting.accounts;
        let Some(hasher) = &accounts.hasher else {
            return Ok(None);
        };

        let counted = lock(&accounts.counts).get(&settings.id).copied();
        let counted = counted.filter(|(_, since)| since.elapsed() < COUNTED_FOR);
        let (refusal, count) = change_cases!(self, settings, |work| {
            let count = match counted {
                Some((count, _)) => count,
                None => queries::count(work).await?,
            };
            work.write_fingerprints(&hasher.key_id, fingerprints, merge, count)
                .await
        })?;

        let since = counted.map_or_else(Instant::now, |(_, since)| since);
        let mut counts = lock(&accounts.counts);
        counts.retain(|_, (_, since)| since.elapsed() < COUNTED_FOR);
        counts.insert(settings.id, (count, since));

        Ok(refusal)
    }

    async fn keep_names(
        &self,
        settings: &Arc<GuildSettings>,
        names: Vec<NewName>,
    ) -> Result<(), Failure> {
        if names.is_empty() {
            return Ok(());
        }

        let has_room = change_cases!(self, settings, |work| {
            let mut has_room = true;
            for name in &names {
                has_room &= work.add_name(name).await?;
            }
            Ok(has_room)
        })?;

        if !has_room {
            self.report_full(settings.id, Refusal::Storage);
        }

        Ok(())
    }

    async fn remove_fingerprint(
        &self,
        settings: &Arc<GuildSettings>,
        id: UserId,
    ) -> Result<(), Failure> {
        let removed = change_cases!(self, settings, |work| { work.remove_fingerprint(id).await })?;
        // Lowered rather than dropped, so a busy server isn't counted again whenever someone
        // leaves.
        let mut counts = lock(&self.detecting.accounts.counts);
        if let Some((count, _)) = counts.get_mut(&settings.id) {
            *count = (*count - removed as i64).max(0);
        }
        Ok(())
    }

    /// # Returns
    ///
    /// Whether any are left.
    async fn clear_fingerprints(&self, settings: &Arc<GuildSettings>) -> Result<bool, Failure> {
        let goes_on = change_cases!(self, settings, |work| { work.clear_fingerprints().await })?;
        lock(&self.detecting.accounts.counts).remove(&settings.id);
        Ok(goes_on)
    }

    async fn forget_surface(
        &self,
        settings: &Arc<GuildSettings>,
        surface: &str,
    ) -> Result<bool, Failure> {
        change_cases!(self, settings, |work| {
            work.forget_surface(surface).await
        })
    }

    async fn withhold_values(
        &self,
        settings: &Arc<GuildSettings>,
        hashes: Vec<String>,
    ) -> Result<(), Failure> {
        change_cases!(self, settings, |work| {
            work.withhold_values(&hashes).await
        })
    }
}

mod queries {
    use std::collections::{HashMap, HashSet};

    use diesel::{
        ExpressionMethods, OptionalExtension, QueryDsl, QueryResult,
        dsl::count_star,
        sql_query,
        sql_types::{Array, BigInt, Text},
        upsert::excluded,
    };
    use diesel_async::{AsyncPgConnection, RunQueryDsl};
    use jiff::Timestamp;
    use repaint_config::tiers::Limit;
    use repaint_database::{
        CountedTable, next_id,
        tables::{
            detection_name, detection_profile, detection_profile_sweep, detection_withheld_value,
        },
    };
    use serde_json::{Value, json};

    use super::{Hashes, Merge, NewName, Refusal, SURFACES, Sweep};
    use crate::lib::{
        detection::{cases::Work, upkeep::Sized},
        utils::{GuildId, UserId},
    };

    // What fingerprints and names take up besides their text.
    const FINGERPRINT_BYTES: i64 = 112;
    const SURFACE_BYTES: i64 = 40;
    const NAME_BYTES: i64 = 128;

    /// How many names of each kind a member's history keeps.
    const MAX_NAMES: usize = 20;
    const MAX_WITHHELD: i64 = 10_000;
    const CLEARED_AT_ONCE: i64 = 1_000;
    const CHANGED_AT_ONCE: i64 = 5_000;

    fn read_hashes(stored: &Value) -> Hashes {
        let known = SURFACES.into_iter().filter_map(|surface| {
            let hash = stored.get(surface)?.as_str()?;
            Some((surface, hash.to_owned()))
        });
        known.collect()
    }

    /// Gets what was kept of a member's profile with the same key.
    pub async fn fingerprint(
        connection: &mut AsyncPgConnection,
        guild_id: GuildId,
        id: UserId,
        key_id: &str,
    ) -> QueryResult<Option<Hashes>> {
        let hashes: Option<Value> = detection_profile::table
            .find((guild_id.to_string(), id.to_string()))
            .filter(detection_profile::key_id.eq(key_id))
            .select(detection_profile::hashes)
            .first(connection)
            .await
            .optional()?;
        Ok(hashes.as_ref().map(read_hashes))
    }

    /// Picks the values that were withheld before.
    pub async fn withheld(
        connection: &mut AsyncPgConnection,
        guild_id: GuildId,
        hashes: &[String],
    ) -> QueryResult<HashSet<String>> {
        let found: Vec<String> = detection_withheld_value::table
            .filter(detection_withheld_value::guild_id.eq(guild_id.to_string()))
            .filter(detection_withheld_value::value_hash.eq_any(hashes))
            .select(detection_withheld_value::value_hash)
            .load(connection)
            .await?;
        Ok(found.into_iter().collect())
    }

    /// Picks the servers whose profiles are kept.
    pub async fn swept(
        connection: &mut AsyncPgConnection,
        guild_ids: &[GuildId],
    ) -> QueryResult<HashSet<GuildId>> {
        let ids: Vec<_> = guild_ids.iter().map(GuildId::to_string).collect();
        let found: Vec<String> = detection_profile_sweep::table
            .filter(detection_profile_sweep::guild_id.eq_any(ids))
            .select(detection_profile_sweep::guild_id)
            .load(connection)
            .await?;
        Ok(found.iter().filter_map(|id| id.parse().ok()).collect())
    }

    type SweepRow = (
        String,
        Option<Vec<String>>,
        Option<Vec<String>>,
        String,
        Timestamp,
        Option<Timestamp>,
    );

    pub async fn sweep(
        connection: &mut AsyncPgConnection,
        guild_id: GuildId,
    ) -> QueryResult<Option<Sweep>> {
        use detection_profile_sweep as sweep;
        let found: Option<SweepRow> = sweep::table
            .find(guild_id.to_string())
            .select((
                sweep::key_id,
                sweep::taken,
                sweep::reading,
                sweep::cursor,
                sweep::started_at,
                sweep::finished_at,
            ))
            .first(connection)
            .await
            .optional()?;

        let read = |(key_id, taken, reading, cursor, started_at, finished_at): SweepRow| Sweep {
            key_id,
            taken: taken.unwrap_or_default(),
            reading: reading.unwrap_or_default(),
            cursor,
            started_at,
            finished_at,
        };

        Ok(found.map(read))
    }

    pub async fn save_sweep(
        connection: &mut AsyncPgConnection,
        guild_id: GuildId,
        saved: &Sweep,
    ) -> QueryResult<()> {
        use detection_profile_sweep as sweep;
        let changes = (
            sweep::key_id.eq(&saved.key_id),
            sweep::taken.eq(&saved.taken),
            sweep::reading.eq(&saved.reading),
            sweep::cursor.eq(&saved.cursor),
            sweep::started_at.eq(saved.started_at),
            sweep::finished_at.eq(saved.finished_at),
        );

        diesel::insert_into(sweep::table)
            .values((sweep::guild_id.eq(guild_id.to_string()), changes))
            .on_conflict(sweep::guild_id)
            .do_update()
            .set(changes)
            .execute(connection)
            .await?;

        Ok(())
    }

    /// Counts a server's fingerprints.
    pub async fn count(work: &mut Work<'_>) -> QueryResult<i64> {
        detection_profile::table
            .filter(detection_profile::guild_id.eq(&work.context.guild_id))
            .select(count_star())
            .first(work.connection)
            .await
    }

    impl Work<'_> {
        /// # Returns
        ///
        /// Why some weren't kept, and how many fingerprints the server has now.
        pub(super) async fn write_fingerprints(
            &mut self,
            key_id: &str,
            fingerprints: Vec<(UserId, Hashes)>,
            merge: Merge,
            mut count: i64,
        ) -> QueryResult<(Option<Refusal>, i64)> {
            use detection_profile as profile;
            let guild_id = &self.context.guild_id;
            let ids: Vec<_> = fingerprints.iter().map(|(id, _)| id.to_string()).collect();
            let known: Vec<(String, String, Value, i32)> = profile::table
                .filter(profile::guild_id.eq(guild_id))
                .filter(profile::member_id.eq_any(&ids))
                .select((
                    profile::member_id,
                    profile::key_id,
                    profile::hashes,
                    profile::size,
                ))
                .load(self.connection)
                .await?;

            let known: HashMap<_, _> = known
                .into_iter()
                .map(|(id, key, hashes, size)| (id, (key, hashes, size)))
                .collect();
            let mut refusal = None;
            let mut rows = Vec::new();
            for ((_, hashes), id) in fingerprints.into_iter().zip(ids) {
                let row = known.get(&id);
                let next = match row {
                    Some((key, held, _)) if key == key_id => merge(&read_hashes(held), hashes),
                    _ => hashes,
                };
                let size = FINGERPRINT_BYTES + next.len() as i64 * SURFACE_BYTES;
                let added = size - row.map_or(0, |(.., size)| i64::from(*size));
                if row.is_none() && count >= self.context.limit(Limit::AccountFingerprints) {
                    refusal = Some(Refusal::Limit);
                    continue;
                }

                let most = self.context.limit(Limit::DetectionStorageBytes);
                if added > 0 && self.used_bytes + added > most {
                    refusal = Some(Refusal::Storage);
                    continue;
                }

                rows.push((
                    profile::guild_id.eq(guild_id),
                    profile::member_id.eq(id),
                    profile::key_id.eq(key_id),
                    profile::hashes.eq(json!(next)),
                    profile::updated_at.eq(self.context.now),
                    profile::size.eq(size as i32),
                ));
                self.used_bytes += added;
                count += i64::from(row.is_none());
            }

            if rows.is_empty() {
                return Ok((refusal, count));
            }

            diesel::insert_into(profile::table)
                .values(rows)
                .on_conflict((profile::guild_id, profile::member_id))
                .do_update()
                .set((
                    profile::key_id.eq(excluded(profile::key_id)),
                    profile::hashes.eq(excluded(profile::hashes)),
                    profile::updated_at.eq(excluded(profile::updated_at)),
                    profile::size.eq(excluded(profile::size)),
                ))
                .execute(self.connection)
                .await?;

            // A server that keeps any is known to, so they're cleared with its switches.
            diesel::insert_into(detection_profile_sweep::table)
                .values((
                    detection_profile_sweep::guild_id.eq(guild_id),
                    detection_profile_sweep::key_id.eq(key_id),
                    detection_profile_sweep::taken.eq(Vec::<String>::new()),
                    detection_profile_sweep::reading.eq(Vec::<String>::new()),
                    detection_profile_sweep::cursor.eq("0"),
                    detection_profile_sweep::started_at.eq(self.context.now),
                ))
                .on_conflict_do_nothing()
                .execute(self.connection)
                .await?;

            Ok((refusal, count))
        }

        /// Adds a name to a member's history, unless it's the latest or was withheld.
        ///
        /// # Returns
        ///
        /// Whether there was room.
        pub(super) async fn add_name(&mut self, new: &NewName) -> QueryResult<bool> {
            use detection_name as name;
            let guild_id = &self.context.guild_id;
            let hashes = [new.hash.clone()];
            if !withheld(self.connection, self.context.guild, &hashes)
                .await?
                .is_empty()
            {
                return Ok(true);
            }

            let member_id = new.member_id.to_string();
            let kept: Vec<(i32, String, i32)> = name::table
                .filter(name::guild_id.eq(guild_id))
                .filter(name::member_id.eq(&member_id))
                .filter(name::surface.eq(new.surface))
                .order((name::first_seen_at.desc(), name::id.desc()))
                .select((name::id, name::value_hash, name::size))
                .load(self.connection)
                .await?;
            if kept.first().is_some_and(|(_, hash, _)| *hash == new.hash) {
                return Ok(true);
            }

            let size = NAME_BYTES + new.value.len() as i64;
            if self.used_bytes + size > self.context.limit(Limit::DetectionStorageBytes) {
                return Ok(false);
            }

            let id = next_id(self.connection, guild_id, CountedTable::DetectionName).await?;
            diesel::insert_into(name::table)
                .values((
                    name::guild_id.eq(guild_id),
                    name::id.eq(id),
                    name::member_id.eq(&member_id),
                    name::surface.eq(new.surface),
                    name::value.eq(&new.value),
                    name::value_hash.eq(&new.hash),
                    name::first_seen_at.eq(self.context.now),
                    name::size.eq(size as i32),
                ))
                .execute(self.connection)
                .await?;
            self.used_bytes += size;
            let extra = kept.get(MAX_NAMES - 1..).unwrap_or_default();
            if !extra.is_empty() {
                let ids = extra.iter().map(|(id, ..)| *id);
                diesel::delete(name::table)
                    .filter(name::guild_id.eq(guild_id))
                    .filter(name::id.eq_any(ids))
                    .execute(self.connection)
                    .await?;
                self.used_bytes -= extra.iter().map(|(.., size)| i64::from(*size)).sum::<i64>();
            }

            Ok(true)
        }

        pub(super) async fn remove_fingerprint(&mut self, id: UserId) -> QueryResult<usize> {
            let rows: Vec<Sized> = sql_query(
                r#"DELETE FROM "DetectionProfile" WHERE guild_id = $1 AND member_id = $2
                    RETURNING size"#,
            )
            .bind::<Text, _>(&self.context.guild_id)
            .bind::<Text, _>(id.to_string())
            .load(self.connection)
            .await?;

            Ok(self.free(&rows))
        }

        /// # Returns
        ///
        /// Whether any are left.
        pub(super) async fn clear_fingerprints(&mut self) -> QueryResult<bool> {
            let rows: Vec<Sized> = sql_query(
                r#"DELETE FROM "DetectionProfile" WHERE guild_id = $1 AND member_id IN (
                    SELECT member_id FROM "DetectionProfile" WHERE guild_id = $1 LIMIT $2)
                    RETURNING size"#,
            )
            .bind::<Text, _>(&self.context.guild_id)
            .bind::<BigInt, _>(CLEARED_AT_ONCE)
            .load(self.connection)
            .await?;
            if self.free(&rows) == CLEARED_AT_ONCE as usize {
                return Ok(true);
            }

            diesel::delete(detection_profile_sweep::table.find(&self.context.guild_id))
                .execute(self.connection)
                .await?;

            Ok(false)
        }

        /// Forgets what members have for a surface.
        ///
        /// # Returns
        ///
        /// Whether any are left.
        pub(super) async fn forget_surface(&mut self, surface: &str) -> QueryResult<bool> {
            let changed = sql_query(format!(
                r#"UPDATE "DetectionProfile"
                    SET hashes = hashes - $2, size = size - {SURFACE_BYTES}
                    WHERE guild_id = $1 AND member_id IN (
                        SELECT member_id FROM "DetectionProfile"
                        WHERE guild_id = $1 AND jsonb_exists(hashes, $2) LIMIT $3)"#
            ))
            .bind::<Text, _>(&self.context.guild_id)
            .bind::<Text, _>(surface)
            .bind::<BigInt, _>(CHANGED_AT_ONCE)
            .execute(self.connection)
            .await?;

            self.used_bytes -= changed as i64 * SURFACE_BYTES;
            Ok(changed as i64 == CHANGED_AT_ONCE)
        }

        /// Remembers values that were withheld, the newest of them, and deletes names that are
        /// among them.
        pub(super) async fn withhold_values(&mut self, hashes: &[String]) -> QueryResult<()> {
            use detection_withheld_value as value;
            let guild_id = &self.context.guild_id;
            let now = self.context.now;
            let rows = hashes.iter().map(|hash| {
                (
                    value::guild_id.eq(guild_id),
                    value::value_hash.eq(hash),
                    value::created_at.eq(now),
                )
            });

            diesel::insert_into(value::table)
                .values(Vec::from_iter(rows))
                .on_conflict((value::guild_id, value::value_hash))
                .do_update()
                .set(value::created_at.eq(now))
                .execute(self.connection)
                .await?;
            sql_query(
                r#"DELETE FROM "DetectionWithheldValue" WHERE guild_id = $1 AND value_hash IN (
                    SELECT value_hash FROM "DetectionWithheldValue" WHERE guild_id = $1
                    ORDER BY created_at DESC, value_hash OFFSET $2)"#,
            )
            .bind::<Text, _>(guild_id)
            .bind::<BigInt, _>(MAX_WITHHELD)
            .execute(self.connection)
            .await?;
            let names: Vec<Sized> = sql_query(
                r#"DELETE FROM "DetectionName" WHERE guild_id = $1 AND value_hash = ANY($2)
                    RETURNING size"#,
            )
            .bind::<Text, _>(guild_id)
            .bind::<Array<Text>, _>(hashes)
            .load(self.connection)
            .await?;

            self.free(&names);

            Ok(())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const SERVER: GuildId = GuildId::new(1);
    const MEMBER: UserId = UserId::new(2);

    fn hasher() -> Hasher {
        Hasher::new("0123456789abcdef0123456789abcdef").unwrap()
    }

    /// Made with the TypeScript version, so its stored hashes keep working.
    #[test]
    fn hashes_like_before() {
        let hasher = hasher();
        assert_eq!(hasher.key_id, "2c3478990b951299");
        assert_eq!(hasher.hash(SERVER, "Some näme"), "ywLYxQ1yECW4ZQekW0moMS");
    }

    #[test]
    fn notices_what_changed() {
        let hashes = |entries: &[(Surface, &str)]| -> Hashes {
            let entries = entries.iter();
            entries
                .map(|(surface, hash)| (*surface, (*hash).to_owned()))
                .collect()
        };

        let kept = hashes(&[("username", "a"), ("avatar", "b")]);
        let compared = compare(
            &kept,
            &hashes(&[("username", "c"), ("avatar", ""), ("nickname", "d")]),
        );
        assert_eq!(compared.changed, ["username"]);
        assert!(compared.is_new);
        let next = hashes(&[("username", "c"), ("avatar", "b"), ("nickname", "d")]);
        assert_eq!(compared.next, next);
        assert!(!compare(&kept, &kept).is_new);
    }

    #[test]
    fn reads_statuses_and_tags() {
        let activity: Activity = serde_json::from_str(
            r#"{"type": 4, "state": " join \n  my server ",
                "emoji": {"id": "5", "name": "wave", "animated": true}}"#,
        )
        .unwrap();
        let values = Values::from([
            (STATUS, activity.value()),
            ("server_tag", "TAG\nbadge\n9".to_owned()),
            ("avatar_decoration", "one,two".to_owned()),
        ]);
        let hasher = hasher();
        let texts = found_texts(&hasher, SERVER, &SURFACES, &values);
        let texts: Vec<_> = texts.iter().map(|found| found.what.as_str()).collect();
        assert_eq!(
            texts,
            ["Server tag: TAG", "Custom status: :wave: join my server"]
        );

        let pictures = found_pictures(&hasher, (SERVER, MEMBER), &SURFACES, &values);
        let paths: Vec<_> = pictures
            .iter()
            .map(|found| found.what.as_str())
            .filter_map(|url| url.split(".com/").nth(1))
            .collect();
        assert_eq!(
            paths,
            [
                "avatar-decoration-presets/one.png",
                "avatar-decoration-presets/two.png",
                "guild-tag-badges/9/badge.png",
                "emojis/5.gif?size=128",
            ]
        );
    }

    #[test]
    fn reads_only_what_is_missing() {
        let now = Timestamp::UNIX_EPOCH;
        let plan = |kept, surfaces: &[Surface]| plan_sweep(kept, surfaces, "key", now);
        let first = plan(None, &["username", STATUS]);
        assert!(first.is_new && first.sweep.reading == ["username"]);
        assert_eq!(first.sweep.taken, [STATUS]);

        // The same again goes on where it was.
        let started = Sweep {
            cursor: "7".to_owned(),
            ..first.sweep
        };
        let again = plan(Some(started.clone()), &["username", STATUS]);
        assert!(!again.is_new && again.sweep == started);

        let done = Sweep {
            taken: vec![STATUS.to_owned(), "username".to_owned()],
            reading: Vec::new(),
            ..started
        };
        assert!(!plan(Some(done.clone()), &["username", STATUS]).is_new);
        let fewer = plan(Some(done), &["username"]);
        assert!(fewer.is_new && fewer.dropped == [STATUS] && fewer.sweep.reading.is_empty());
    }

    #[test]
    fn takes_turns_with_banners() {
        let mut banners = Banners::default();
        let fetch = |is_join| BannerFetch {
            is_join,
            roles: Vec::new(),
        };
        let other = GuildId::new(9);
        banners.add(SERVER, MEMBER, fetch(true));
        banners.add(SERVER, UserId::new(3), fetch(false));
        banners.add(other, MEMBER, fetch(false));
        banners.add(SERVER, MEMBER, fetch(false));

        let mut next = || {
            banners
                .next(|_| false)
                .map(|(guild, id, fetch)| (guild, id, fetch.is_join))
        };
        assert_eq!(next(), Some((SERVER, MEMBER, true)));
        assert_eq!(next(), Some((other, MEMBER, false)));
        assert_eq!(next(), Some((SERVER, UserId::new(3), false)));
        assert_eq!(next(), None);
    }
}
