//! Keys, declared kinds and webhook addresses of plugin apps.

use std::collections::{HashMap, HashSet};

use aes_gcm::{Aes256Gcm, KeyInit, aead::Aead};
use base64::{
    Engine as _,
    prelude::{BASE64_STANDARD, BASE64_URL_SAFE_NO_PAD},
};
use diesel::{QueryResult, prelude::*};
use diesel_async::{AsyncConnection, AsyncPgConnection, RunQueryDsl};
use jiff::{SignedDuration, Timestamp};
use repaint_config::plugins::{Kind, Manifest};
use repaint_database::tables::{
    plugin_app_state, plugin_key, plugin_kind_version, plugin_notice, plugin_webhook,
};
use repaint_service::{environment, warning};
use serde_json::Value;
use sha2::{Digest, Sha256};

use crate::{
    app::App,
    lib::{
        handling::Failure,
        http::is_same,
        utils::{GuildId, UserId, lock_key},
    },
};

/// The most keys an app can have that don't run out, and that work at all.
const MAX_KEYS: usize = 5;
const MAX_WORKING_KEYS: usize = 10;

/// How long a key that no longer works is still listed.
const DEAD_KEY_KEPT: SignedDuration = SignedDuration::from_hours(30 * 24);

/// How often it's noted when a key was last used.
const TOUCH_EVERY: SignedDuration = SignedDuration::from_secs(60);

/// The most older versions kept of a kind, and versions of all of an app's kinds.
const MAX_OLD_VERSIONS: usize = 5;
const MAX_VERSIONS: usize = 200;

// Signing secrets, which are kept encrypted.

/// The key that webhooks' signing secrets are kept under.
pub struct SecretKey(Aes256Gcm);

impl SecretKey {
    /// Reads it from the environment. Without it, apps can't have webhooks.
    pub fn from_environment() -> Option<Self> {
        let encoded = environment::text("PLUGIN_SECRET_KEY")?;
        let key = BASE64_STANDARD.decode(encoded.trim()).ok();
        let key = key.and_then(|key| Aes256Gcm::new_from_slice(&key).ok());
        if key.is_none() {
            warning!("PLUGIN_SECRET_KEY isn't 32 bytes in base64, so plugin apps get no webhooks.");
        }
        key.map(Self)
    }

    pub fn seal(&self, secret: &str) -> Result<String, Failure> {
        let mut nonce = [0; 12];
        fill(&mut nonce)?;
        let sealed = self
            .0
            .encrypt(&nonce.into(), secret.as_bytes())
            .map_err(|_| Failure::Other("a webhook secret can't be sealed".to_owned()))?;
        let (text, tag) = sealed.split_at(sealed.len() - 16);
        let [nonce, text, tag] =
            [&nonce[..], text, tag].map(|part| BASE64_URL_SAFE_NO_PAD.encode(part));

        Ok(format!("v1.{nonce}.{text}.{tag}"))
    }

    pub fn open(&self, sealed: &str) -> Result<String, Failure> {
        let parts: Vec<&str> = sealed.split('.').collect();
        let opened = match parts[..] {
            ["v1", nonce, text, tag] => {
                let read = |part| BASE64_URL_SAFE_NO_PAD.decode(part).ok();
                let parts = (read(nonce), read(text), read(tag));
                let (Some(nonce), Some(text), Some(tag)) = parts else {
                    return Err(unreadable());
                };
                let nonce: [u8; 12] = nonce.try_into().map_err(|_| unreadable())?;
                self.0.decrypt(&nonce.into(), &[text, tag].concat()[..])
            }
            _ => return Err(unreadable()),
        };

        String::from_utf8(opened.map_err(|_| unreadable())?).map_err(|_| unreadable())
    }
}

fn unreadable() -> Failure {
    Failure::Other("a webhook secret can't be read".to_owned())
}

pub fn new_signing_secret() -> Result<String, Failure> {
    let mut secret = [0; 32];
    fill(&mut secret)?;
    Ok(format!("whsec_{}", BASE64_URL_SAFE_NO_PAD.encode(secret)))
}

fn fill(bytes: &mut [u8]) -> Result<(), Failure> {
    let filled = getrandom::fill(bytes);
    filled.map_err(|error| Failure::Other(format!("no random numbers: {error}")))
}

pub fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

// Keys.

/// A key as its app sends it: `tk1.server.key.secret`.
#[derive(Clone, Debug, PartialEq)]
pub struct KeyParts {
    pub guild_id: GuildId,
    pub key_id: String,
    secret: String,
}

impl KeyParts {
    pub fn read(key: &str) -> Option<Self> {
        let mut parts = key.split('.');
        let version = parts.next()?;
        let guild_id = parts.next()?;
        let key_id = parts.next()?;
        let secret = parts.next()?;

        let is_guild = (17..=20).contains(&guild_id.len())
            && guild_id.bytes().all(|byte| byte.is_ascii_digit());
        let is_id = (8..=32).contains(&key_id.len())
            && key_id
                .bytes()
                .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit());
        let is_secret = secret.len() == 43
            && secret
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || b"_-".contains(&byte));
        let is_key = version == "tk1" && is_guild && is_id && is_secret && parts.next().is_none();
        is_key.then_some(())?;

        Some(Self {
            guild_id: guild_id.parse().ok()?,
            key_id: key_id.to_owned(),
            secret: secret.to_owned(),
        })
    }
}

#[derive(Clone, Debug, Queryable, Selectable)]
#[diesel(table_name = plugin_key)]
pub struct Key {
    pub id: String,
    pub app_id: String,
    pub name: String,
    secret_hash: String,
    /// The kinds it can send, or every kind when there are none.
    kinds: Option<Vec<String>>,
    pub requests_per_minute: Option<i32>,
    pub created_at: Timestamp,
    pub created_by: String,
    pub expires_at: Option<Timestamp>,
    pub revoked_at: Option<Timestamp>,
    pub last_used_at: Option<Timestamp>,
    pub last_ip: Option<String>,
}

impl Key {
    pub fn kinds(&self) -> &[String] {
        self.kinds.as_deref().unwrap_or_default()
    }

    pub fn can_send(&self, kind: &str) -> bool {
        self.kinds().is_empty() || self.kinds().iter().any(|allowed| allowed == kind)
    }
}

/// What a new key may do.
#[derive(Clone, Debug)]
pub struct KeyScope {
    pub name: String,
    pub kinds: Vec<String>,
    pub requests_per_minute: Option<i32>,
}

#[derive(Debug)]
pub enum Issued {
    Key { id: String, key: String },
    TooMany,
    NotFound,
}

/// What a key that was sent is good for.
pub enum Authentication {
    Works(Box<Key>),
    /// It's the right key, but it was revoked or ran out.
    Dead(Box<Key>),
    Unknown,
}

fn hash(secret: &str) -> String {
    hex(&Sha256::digest(secret))
}

async fn find_key(
    connection: &mut AsyncPgConnection,
    guild_id: &str,
    key_id: &str,
) -> QueryResult<Option<Key>> {
    plugin_key::table
        .find((guild_id, key_id))
        .select(Key::as_select())
        .first(connection)
        .await
        .optional()
}

/// Keeps others from changing an app's keys, kinds and webhook until the transaction ends.
async fn lock_app(
    connection: &mut AsyncPgConnection,
    guild_id: &str,
    app_id: &str,
) -> QueryResult<()> {
    lock_key(connection, &format!("plugin:{guild_id}:{app_id}")).await
}

/// Deletes an app's keys that stopped working long ago, and gets those that work.
async fn working_keys(
    connection: &mut AsyncPgConnection,
    guild_id: &str,
    app_id: &str,
    now: Timestamp,
) -> QueryResult<Vec<(String, Option<Timestamp>)>> {
    use plugin_key as key;

    let of_app = key::guild_id.eq(guild_id).and(key::app_id.eq(app_id));
    let long_ago = now - DEAD_KEY_KEPT;
    let is_dead = key::revoked_at
        .lt(long_ago)
        .or(key::expires_at.lt(long_ago))
        .assume_not_null();
    diesel::delete(key::table.filter(of_app).filter(is_dead))
        .execute(connection)
        .await?;

    key::table
        .filter(of_app)
        .filter(key::revoked_at.is_null())
        .filter(
            key::expires_at
                .is_null()
                .or(key::expires_at.assume_not_null().gt(now)),
        )
        .select((key::id, key::expires_at))
        .load(connection)
        .await
}

async fn add_key(
    connection: &mut AsyncPgConnection,
    guild_id: &str,
    app_id: &str,
    scope: &KeyScope,
    created_by: &str,
    now: Timestamp,
) -> Result<Issued, Failure> {
    use plugin_key as key;

    let mut id = [0; 8];
    let mut secret = [0; 32];
    fill(&mut id)?;
    fill(&mut secret)?;

    let id = hex(&id);
    let secret = BASE64_URL_SAFE_NO_PAD.encode(secret);
    diesel::insert_into(key::table)
        .values((
            key::guild_id.eq(guild_id),
            key::id.eq(&id),
            key::app_id.eq(app_id),
            key::name.eq(&scope.name),
            key::secret_hash.eq(hash(&secret)),
            key::kinds.eq(&scope.kinds),
            key::requests_per_minute.eq(scope.requests_per_minute),
            key::created_at.eq(now),
            key::created_by.eq(created_by),
        ))
        .execute(connection)
        .await?;
    let key = format!("tk1.{guild_id}.{id}.{secret}");

    Ok(Issued::Key { id, key })
}

// Declared kinds.

/// Why a manifest that's fine by itself can't follow what was declared before.
#[derive(Debug, PartialEq)]
pub enum Conflict {
    Older,
    Changed,
}

#[derive(Clone, Queryable, Selectable)]
#[diesel(table_name = plugin_kind_version)]
struct Version {
    kind: String,
    version: i32,
    declaration: Value,
    superseded_at: Option<Timestamp>,
}

/// Deletes versions that are no longer accepted, and the oldest when there are too many.
async fn forget_versions(
    connection: &mut AsyncPgConnection,
    (guild_id, app_id): (&str, &str),
    accepted_since: Timestamp,
) -> QueryResult<()> {
    use plugin_kind_version as version;

    let of_app = version::guild_id
        .eq(guild_id)
        .and(version::app_id.eq(app_id));
    let rows: Vec<(String, i32, Option<Timestamp>)> = version::table
        .filter(of_app)
        .order((version::superseded_at.desc(), version::version.desc()))
        .select((version::kind, version::version, version::superseded_at))
        .load(connection)
        .await?;

    let mut total = rows.iter().filter(|row| row.2.is_none()).count();
    let mut kept: HashMap<&str, usize> = HashMap::new();
    for (kind, number, superseded_at) in &rows {
        let Some(superseded_at) = superseded_at else {
            continue;
        };

        let older = kept.entry(kind).or_default();
        if *superseded_at > accepted_since && *older < MAX_OLD_VERSIONS && total < MAX_VERSIONS {
            *older += 1;
            total += 1;
            continue;
        }

        diesel::delete(version::table.find((guild_id, app_id, kind, number)))
            .execute(connection)
            .await?;
    }

    Ok(())
}

// What's known of an app.

/// When an app was last heard, and how its signals did today.
#[derive(Clone, Debug, Queryable, Selectable)]
#[diesel(table_name = plugin_app_state)]
pub struct AppState {
    pub app_id: String,
    pub heard_at: Timestamp,
    pub signal_at: Option<Timestamp>,
    day: String,
    pub accepted: i32,
    pub refused: i32,
}

#[derive(Clone, Debug, Queryable, Selectable)]
#[diesel(table_name = plugin_webhook)]
pub struct Webhook {
    pub app_id: String,
    pub url: String,
    pub secret: String,
    pub delivered_at: Option<Timestamp>,
    pub failed_at: Option<Timestamp>,
    pub failure: Option<String>,
}

/// How setting a webhook changed it, as the audit log says it.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum WebhookChange {
    Set,
    Changed,
    NewSecret,
}

fn day_of(time: Timestamp) -> String {
    time.strftime("%Y-%m-%d").to_string()
}

impl App {
    pub async fn authenticate_plugin(
        &self,
        sent: &KeyParts,
        ip: &str,
    ) -> Result<Authentication, Failure> {
        let guild_id = sent.guild_id.to_string();

        let mut connection = self.database.get().await?;
        let key = find_key(&mut connection, &guild_id, &sent.key_id).await?;
        let is_right =
            |key: &Key| is_same(hash(&sent.secret).as_bytes(), key.secret_hash.as_bytes());
        let Some(key) = key.filter(is_right).map(Box::new) else {
            return Ok(Authentication::Unknown);
        };

        let now = Timestamp::now();
        if key.revoked_at.is_some() || key.expires_at.is_some_and(|end| end <= now) {
            return Ok(Authentication::Dead(key));
        }

        if key
            .last_used_at
            .is_none_or(|last| now.duration_since(last) >= TOUCH_EVERY)
        {
            diesel::update(plugin_key::table.find((&guild_id, &key.id)))
                .set((plugin_key::last_used_at.eq(now), plugin_key::last_ip.eq(ip)))
                .execute(&mut connection)
                .await?;
        }

        Ok(Authentication::Works(key))
    }

    pub async fn plugin_keys(&self, guild_id: GuildId) -> Result<Vec<Key>, Failure> {
        let mut connection = self.database.get().await?;
        let keys = plugin_key::table
            .filter(plugin_key::guild_id.eq(guild_id.to_string()))
            .order((plugin_key::created_at, plugin_key::id))
            .select(Key::as_select());
        Ok(keys.load(&mut connection).await?)
    }

    pub async fn create_plugin_key(
        &self,
        guild_id: GuildId,
        app_id: &str,
        scope: &KeyScope,
        created_by: UserId,
    ) -> Result<Issued, Failure> {
        let guild_id = guild_id.to_string();
        let created_by = created_by.to_string();

        let mut connection = self.database.get().await?;

        connection
            .transaction(async |connection| {
                lock_app(connection, &guild_id, app_id).await?;
                let now = Timestamp::now();
                let working = working_keys(connection, &guild_id, app_id, now).await?;
                let lasting = working.iter().filter(|(_, end)| end.is_none()).count();
                if working.len() >= MAX_WORKING_KEYS || lasting >= MAX_KEYS {
                    return Ok(Issued::TooMany);
                }
                add_key(connection, &guild_id, app_id, scope, &created_by, now).await
            })
            .await
    }

    /// Replaces a key, which goes on working for a while.
    pub async fn rotate_plugin_key(
        &self,
        guild_id: GuildId,
        key_id: &str,
        overlap: SignedDuration,
        created_by: UserId,
    ) -> Result<Issued, Failure> {
        let guild_id = guild_id.to_string();
        let created_by = created_by.to_string();

        let mut connection = self.database.get().await?;
        let Some(key) = find_key(&mut connection, &guild_id, key_id).await? else {
            return Ok(Issued::NotFound);
        };

        connection
            .transaction(async |connection| {
                lock_app(connection, &guild_id, &key.app_id).await?;
                let now = Timestamp::now();
                let working = working_keys(connection, &guild_id, &key.app_id, now).await?;

                // One that already runs out isn't replaced twice.
                if !working
                    .iter()
                    .any(|(id, end)| id == key_id && end.is_none())
                {
                    return Ok(Issued::NotFound);
                }
                if working.len() >= MAX_WORKING_KEYS {
                    return Ok(Issued::TooMany);
                }

                diesel::update(plugin_key::table.find((&guild_id, key_id)))
                    .set(plugin_key::expires_at.eq(now + overlap))
                    .execute(connection)
                    .await?;
                let scope = KeyScope {
                    name: key.name.clone(),
                    kinds: key.kinds().to_vec(),
                    requests_per_minute: key.requests_per_minute,
                };

                add_key(connection, &guild_id, &key.app_id, &scope, &created_by, now).await
            })
            .await
    }

    /// Stops a key from working, unless it was already.
    pub async fn revoke_plugin_key(
        &self,
        guild_id: GuildId,
        key_id: &str,
    ) -> Result<bool, Failure> {
        let mut connection = self.database.get().await?;
        let key = plugin_key::table
            .find((guild_id.to_string(), key_id))
            .filter(plugin_key::revoked_at.is_null());
        let changed = diesel::update(key)
            .set(plugin_key::revoked_at.eq(Timestamp::now()))
            .execute(&mut connection)
            .await?;

        Ok(changed > 0)
    }

    /// How long an older version of a kind is accepted once there's a newer one.
    fn version_grace(&self) -> SignedDuration {
        SignedDuration::from_hours(self.detecting.plugins.version_grace_days * 24)
    }

    /// Saves the kinds an app has. Those it leaves out are only accepted for a while longer.
    pub async fn declare_plugin_kinds(
        &self,
        guild_id: GuildId,
        app_id: &str,
        manifest: &Manifest,
    ) -> Result<Result<(), (String, Conflict)>, Failure> {
        use plugin_kind_version as version;

        let guild_id = guild_id.to_string();
        let declared: Vec<(&Kind, Value)> = manifest
            .kinds
            .iter()
            .map(|kind| Ok((kind, serde_json::to_value(kind)?)))
            .collect::<Result<_, serde_json::Error>>()
            .map_err(|error| Failure::Other(format!("a kind can't be written: {error}")))?;

        let mut connection = self.database.get().await?;

        connection
            .transaction(async |connection| {
                lock_app(connection, &guild_id, app_id).await?;
                let of_app = version::guild_id
                    .eq(&guild_id)
                    .and(version::app_id.eq(app_id));
                let rows: Vec<Version> = version::table
                    .filter(of_app)
                    .order(version::version)
                    .select(Version::as_select())
                    .load(connection)
                    .await?;

                let latest: HashMap<&str, &Version> =
                    rows.iter().map(|row| (row.kind.as_str(), row)).collect();
                for (kind, declaration) in &declared {
                    let Some(known) = latest.get(kind.kind.as_str()) else {
                        continue;
                    };
                    if known.version > kind.version {
                        return Ok(Err((kind.kind.clone(), Conflict::Older)));
                    }
                    if known.version == kind.version && known.declaration != *declaration {
                        return Ok(Err((kind.kind.clone(), Conflict::Changed)));
                    }
                }

                let now = Timestamp::now();
                let current: HashSet<(&str, i32)> = declared
                    .iter()
                    .map(|(kind, _)| (kind.kind.as_str(), kind.version))
                    .collect();
                for row in &rows {
                    let is_current = current.contains(&(row.kind.as_str(), row.version));

                    // A kind may be declared again after it was left out.
                    if is_current == row.superseded_at.is_none() {
                        continue;
                    }

                    let row = version::table.find((&guild_id, app_id, &row.kind, row.version));
                    diesel::update(row)
                        .set(version::superseded_at.eq((!is_current).then_some(now)))
                        .execute(connection)
                        .await?;
                }

                for (kind, declaration) in &declared {
                    let known = latest.get(kind.kind.as_str());
                    if known.is_some_and(|known| known.version == kind.version) {
                        continue;
                    }

                    diesel::insert_into(version::table)
                        .values((
                            version::guild_id.eq(&guild_id),
                            version::app_id.eq(app_id),
                            version::kind.eq(&kind.kind),
                            version::version.eq(kind.version),
                            version::declaration.eq(declaration),
                            version::declared_at.eq(now),
                        ))
                        .execute(connection)
                        .await?;
                }

                let since = now - self.version_grace();
                forget_versions(connection, (&guild_id, app_id), since).await?;

                Ok::<_, Failure>(Ok(()))
            })
            .await
    }

    /// Gets the kinds an app has now.
    pub async fn plugin_kinds(
        &self,
        guild_id: GuildId,
        app_id: &str,
    ) -> Result<Vec<Kind>, Failure> {
        use plugin_kind_version as version;

        let mut connection = self.database.get().await?;
        let declarations: Vec<Value> = version::table
            .filter(version::guild_id.eq(guild_id.to_string()))
            .filter(version::app_id.eq(app_id))
            .filter(version::superseded_at.is_null())
            .order(version::kind)
            .select(version::declaration)
            .load(&mut connection)
            .await?;

        Ok(declarations.into_iter().filter_map(Kind::saved).collect())
    }

    /// Gets a version of a kind, unless it's too old to be sent.
    pub(super) async fn accepted_kind(
        &self,
        guild_id: GuildId,
        app_id: &str,
        (kind, number): (&str, i32),
    ) -> Result<Option<Kind>, Failure> {
        use plugin_kind_version as version;

        let mut connection = self.database.get().await?;
        let row: Option<(Value, Option<Timestamp>)> = version::table
            .find((guild_id.to_string(), app_id, kind, number))
            .select((version::declaration, version::superseded_at))
            .first(&mut connection)
            .await
            .optional()?;

        let since = Timestamp::now() - self.version_grace();
        let accepted = row.filter(|(_, superseded_at)| superseded_at.is_none_or(|at| at > since));

        Ok(accepted.and_then(|(declaration, _)| Kind::saved(declaration)))
    }

    /// Notes that an app was heard, and how many of its signals were accepted and refused.
    pub(super) async fn hear_plugin(
        &self,
        guild_id: GuildId,
        app_id: &str,
        (accepted, refused): (i32, i32),
    ) -> Result<(), Failure> {
        use plugin_app_state as state;

        let now = Timestamp::now();
        let day = day_of(now);
        let guild_id = guild_id.to_string();
        let signal_at = (accepted > 0).then_some(now);

        let mut connection = self.database.get().await?;
        diesel::insert_into(state::table)
            .values((
                state::guild_id.eq(guild_id),
                state::app_id.eq(app_id),
                state::heard_at.eq(now),
                state::signal_at.eq(signal_at),
                state::day.eq(&day),
                state::accepted.eq(accepted),
                state::refused.eq(refused),
            ))
            .on_conflict((state::guild_id, state::app_id))
            .do_update()
            .set((
                state::heard_at.eq(now),
                // Without a signal, the time of the last one stays.
                signal_at.map(|at| state::signal_at.eq(at)),
                state::day.eq(&day),
                state::accepted.eq(diesel::dsl::case_when(
                    state::day.eq(&day),
                    state::accepted + accepted,
                )
                .otherwise(accepted)),
                state::refused.eq(diesel::dsl::case_when(
                    state::day.eq(&day),
                    state::refused + refused,
                )
                .otherwise(refused)),
            ))
            .execute(&mut connection)
            .await?;

        Ok(())
    }

    /// Gets what's known of each app. The counts are of today.
    pub async fn plugin_states(
        &self,
        guild_id: GuildId,
    ) -> Result<HashMap<String, AppState>, Failure> {
        let mut connection = self.database.get().await?;
        let states: Vec<AppState> = plugin_app_state::table
            .filter(plugin_app_state::guild_id.eq(guild_id.to_string()))
            .select(AppState::as_select())
            .load(&mut connection)
            .await?;
        let today = day_of(Timestamp::now());
        let states = states.into_iter().map(|mut state| {
            if state.day != today {
                (state.accepted, state.refused) = (0, 0);
            }
            (state.app_id.clone(), state)
        });

        Ok(states.collect())
    }

    /// Takes everything from an app that a server disconnected.
    pub async fn disconnect_plugin(&self, guild_id: GuildId, app_id: &str) -> Result<(), Failure> {
        let guild_id = guild_id.to_string();
        let now = Timestamp::now();

        let mut connection = self.database.get().await?;

        connection
            .transaction(async |connection| {
                lock_app(connection, &guild_id, app_id).await?;
                let keys = plugin_key::table
                    .filter(plugin_key::guild_id.eq(&guild_id))
                    .filter(plugin_key::app_id.eq(app_id))
                    .filter(plugin_key::revoked_at.is_null());
                diesel::update(keys)
                    .set(plugin_key::revoked_at.eq(now))
                    .execute(connection)
                    .await?;
                let kinds = plugin_kind_version::table
                    .filter(plugin_kind_version::guild_id.eq(&guild_id))
                    .filter(plugin_kind_version::app_id.eq(app_id))
                    .filter(plugin_kind_version::superseded_at.is_null());
                diesel::update(kinds)
                    .set(plugin_kind_version::superseded_at.eq(now))
                    .execute(connection)
                    .await?;
                diesel::delete(plugin_app_state::table.find((&guild_id, app_id)))
                    .execute(connection)
                    .await?;
                delete_webhook(connection, &guild_id, app_id).await?;

                Ok(())
            })
            .await
    }

    pub async fn plugin_webhooks(
        &self,
        guild_id: GuildId,
    ) -> Result<HashMap<String, Webhook>, Failure> {
        let mut connection = self.database.get().await?;
        let webhooks: Vec<Webhook> = plugin_webhook::table
            .filter(plugin_webhook::guild_id.eq(guild_id.to_string()))
            .select(Webhook::as_select())
            .load(&mut connection)
            .await?;
        let webhooks = webhooks.into_iter();
        Ok(webhooks.map(|hook| (hook.app_id.clone(), hook)).collect())
    }

    /// Saves where an app hears about cases, with a new signing secret.
    pub async fn save_plugin_webhook(
        &self,
        guild_id: GuildId,
        app_id: &str,
        (url, sealed_secret): (&str, &str),
        set_by: UserId,
    ) -> Result<WebhookChange, Failure> {
        use plugin_webhook as webhook;

        let guild_id = guild_id.to_string();

        let mut connection = self.database.get().await?;

        connection
            .transaction(async |connection| {
                lock_app(connection, &guild_id, app_id).await?;
                let old: Option<String> = webhook::table
                    .find((&guild_id, app_id))
                    .select(webhook::url)
                    .first(connection)
                    .await
                    .optional()?;

                let values = (
                    webhook::url.eq(url),
                    webhook::secret.eq(sealed_secret),
                    webhook::set_at.eq(Timestamp::now()),
                    webhook::set_by.eq(set_by.to_string()),
                    webhook::delivered_at.eq(None::<Timestamp>),
                    webhook::failed_at.eq(None::<Timestamp>),
                    webhook::failure.eq(None::<String>),
                    webhook::is_reported.eq(false),
                );

                diesel::insert_into(webhook::table)
                    .values((
                        webhook::guild_id.eq(&guild_id),
                        webhook::app_id.eq(app_id),
                        values.clone(),
                    ))
                    .on_conflict((webhook::guild_id, webhook::app_id))
                    .do_update()
                    .set(values)
                    .execute(connection)
                    .await?;

                Ok(match old {
                    None => WebhookChange::Set,
                    Some(old) if old == url => WebhookChange::NewSecret,
                    Some(_) => WebhookChange::Changed,
                })
            })
            .await
    }

    /// Removes where an app hears about cases, and returns whether there was such a place.
    pub async fn remove_plugin_webhook(
        &self,
        guild_id: GuildId,
        app_id: &str,
    ) -> Result<bool, Failure> {
        let guild_id = guild_id.to_string();
        let mut connection = self.database.get().await?;
        connection
            .transaction(async |connection| {
                lock_app(connection, &guild_id, app_id).await?;
                Ok(delete_webhook(connection, &guild_id, app_id).await?)
            })
            .await
    }

    /// Deletes kinds that are no longer accepted, and keys that stopped working long ago.
    pub async fn clean_up_plugins(&self) -> Result<(), Failure> {
        let now = Timestamp::now();

        let mut connection = self.database.get().await?;
        let too_old = plugin_kind_version::superseded_at
            .assume_not_null()
            .lt(now - self.version_grace());
        diesel::delete(plugin_kind_version::table.filter(too_old))
            .execute(&mut connection)
            .await?;
        let long_ago = now - DEAD_KEY_KEPT;
        let keys = plugin_key::table
            .filter(plugin_key::revoked_at.lt(long_ago))
            .or_filter(plugin_key::expires_at.lt(long_ago));
        diesel::delete(keys).execute(&mut connection).await?;

        Ok(())
    }
}

async fn delete_webhook(
    connection: &mut AsyncPgConnection,
    guild_id: &str,
    app_id: &str,
) -> QueryResult<bool> {
    let notices = plugin_notice::table
        .filter(plugin_notice::guild_id.eq(guild_id))
        .filter(plugin_notice::app_id.eq(app_id));
    diesel::delete(notices).execute(connection).await?;
    let deleted = diesel::delete(plugin_webhook::table.find((guild_id, app_id)))
        .execute(connection)
        .await?;
    Ok(deleted > 0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_keys() {
        let secret = "a".repeat(43);
        let key = format!("tk1.100000000000000001.0123456789abcdef.{secret}");
        let parts = KeyParts::read(&key).unwrap();
        assert_eq!(parts.guild_id.get(), 100_000_000_000_000_001);
        assert_eq!(
            (parts.key_id.as_str(), parts.secret),
            ("0123456789abcdef", secret)
        );

        for wrong in [
            format!("{key}a"),
            format!("{key}.a"),
            key.replace("tk1", "tk2"),
            key.replace("abcdef", "ABCDEF"),
        ] {
            assert_eq!(KeyParts::read(&wrong), None, "{wrong}");
        }
    }

    #[test]
    fn seals_secrets() {
        let key = SecretKey(Aes256Gcm::new(&[7; 32].into()));
        let sealed = key.seal("whsec_a").unwrap();
        assert!(sealed.starts_with("v1.") && !sealed.contains("whsec"));
        assert_eq!(key.open(&sealed).unwrap(), "whsec_a");
        assert!(key.open("v1.a.b").is_err());
        assert!(
            SecretKey(Aes256Gcm::new(&[8; 32].into()))
                .open(&sealed)
                .is_err()
        );
    }
}
