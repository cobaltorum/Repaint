//! The settings of servers and users. They're loaded when they're first needed, and again after
//! the dashboard, a command, or another program changes them.

mod common;
mod guild;
pub mod instance;
mod kept;
mod messages;
mod queries;
#[cfg(test)]
mod tests;
mod user;

use std::sync::{Arc, LazyLock};

use diesel_async::AsyncConnection;
use redis::AsyncTypedCommands;
use repaint_config::{Issue, PathPart, Settings as _, initial, tiers::Limit};
use repaint_database::{Database, Notice};
use repaint_service::{error, log, warning};
use serde_json::Value;
use tokio::{sync::mpsc, task::spawn_blocking};
use twilight_model::id::Id;

use crate::{
    cache::Cache,
    error_log::{ErrorLog, Problem, Report},
    handling::Failure,
    ids::{GuildId, UserId},
    plans::Plan,
};
pub use guild::{GuildSettings, RenderError};
use kept::Kept;
pub use kept::LoadError;
pub use user::UserSettings;

/// What the database announces when a server's settings or plan change.
pub const GUILD_CHANGED: &str = "config_updated";

/// What the database announces when a user's settings change.
pub const USER_CHANGED: &str = "user_config_updated";

/// The most users whose settings are kept.
const MAX_USERS: usize = 50_000;

/// What a server without settings starts with.
static DEFAULT: LazyLock<Value> = LazyLock::new(|| {
    #[expect(clippy::expect_used, reason = "a test saves the defaults")]
    serde_json::to_value(initial::<repaint_config::Guild>()).expect("the defaults can be saved")
});

/// What the media service needs to know about a server.
#[derive(Debug, PartialEq, Eq)]
pub struct MediaSettings {
    pub guild_id: GuildId,
    pub saves_files: bool,
    /// The largest file it may save.
    pub max_bytes: i64,
}

/// Everyone's settings.
pub struct Settings {
    database: Database,
    cache: Arc<Cache>,
    errors: Arc<ErrorLog>,
    guilds: Arc<Kept<GuildId, GuildSettings>>,
    users: Arc<Kept<UserId, UserSettings>>,
    media: mpsc::UnboundedSender<MediaSettings>,
}

impl Settings {
    /// # Arguments
    ///
    /// * `media` - Gets what the media service needs whenever a server's settings are loaded.
    pub fn new(
        database: Database,
        cache: Arc<Cache>,
        errors: Arc<ErrorLog>,
        media: mpsc::UnboundedSender<MediaSettings>,
    ) -> Self {
        Self {
            database,
            cache,
            errors,
            guilds: Arc::new(Kept::new(usize::MAX)),
            users: Arc::new(Kept::new(MAX_USERS)),
            media,
        }
    }

    /// Gets a server's settings. Broken ones are replaced by the defaults, and the server's
    /// error log says so.
    ///
    /// # Errors
    ///
    /// Returns an error when the database can't be asked.
    pub async fn guild(&self, id: GuildId) -> Result<Arc<GuildSettings>, LoadError> {
        let load = || {
            load_guild(
                id,
                self.database.clone(),
                Arc::clone(&self.cache),
                Arc::clone(&self.errors),
            )
        };
        let media = self.media.clone();
        let when_kept = move |settings: &GuildSettings| {
            // Nothing listens anymore while shutting down.
            let _ = media.send(MediaSettings {
                guild_id: id,
                saves_files: settings.data.transcripts.enabled,
                max_bytes: settings.limit(Limit::MediaFileBytes),
            });
        };
        let is_current = |settings: &GuildSettings| settings.plan.is_current();
        self.guilds.get(id, is_current, load, when_kept).await
    }

    /// Gets a user's settings.
    ///
    /// # Errors
    ///
    /// Returns an error when the database can't be asked.
    pub async fn user(&self, id: UserId) -> Result<Arc<UserSettings>, LoadError> {
        let load = || load_user(id, self.database.clone(), Arc::clone(&self.cache));
        self.users.get(id, |_| true, load, |_| {}).await
    }

    /// Changes a server's settings. It starts from what's saved at that moment, so nobody else's
    /// changes are lost.
    ///
    /// # Errors
    ///
    /// Returns an error when the settings are broken, before or after the change, or when the
    /// database can't save them.
    pub async fn change_guild(
        &self,
        id: GuildId,
        change: impl FnOnce(&mut repaint_config::Guild) + Send,
    ) -> Result<(), Failure> {
        let broken =
            |issues: Vec<Issue>| Failure::Other(format!("they're broken: {}", describe(&issues)));
        let key = id.to_string();
        let mut connection = self.database.get().await?;
        connection
            .transaction(async |connection| {
                let saved = queries::lock_guild(connection, &key, &DEFAULT).await?;
                let mut data = repaint_config::Guild::read(saved).map_err(broken)?;
                change(&mut data);
                let unwritable = |error| Failure::Other(format!("can't be written: {error}"));
                let data = serde_json::to_value(&data).map_err(unwritable)?;
                repaint_config::Guild::read(data.clone()).map_err(broken)?;
                queries::save_guild(connection, &key, &data).await?;
                Ok::<_, Failure>(())
            })
            .await?;
        // The database announces it too, but whoever asks next may be faster.
        self.guilds.forget(id);
        Ok(())
    }

    /// Forgets what the database says has changed. A server's settings are loaded again right
    /// away, since the media service has to know of them too.
    pub fn handle(self: &Arc<Self>, notice: Notice) {
        let changed = match notice {
            Notice::Received { channel, payload } => {
                let is_id = (17..=20).contains(&payload.len())
                    && payload.bytes().all(|byte| byte.is_ascii_digit());
                let Some(id) = payload.parse().ok().filter(|_| is_id) else {
                    return;
                };
                if channel == USER_CHANGED {
                    if let Some(id) = Id::new_checked(id) {
                        self.users.forget(id);
                    }
                    return;
                }
                let Some(id) = Id::new_checked(id) else {
                    return;
                };
                self.guilds.forget(id);
                vec![id]
            }
            Notice::Missed => {
                self.users.forget_all();
                self.guilds.forget_all()
            }
        };

        let settings = Arc::clone(self);
        tokio::spawn(async move {
            for id in changed {
                if let Err(error) = settings.guild(id).await {
                    error!("Server {id}'s changed settings weren't loaded: {error}.");
                }
            }
        });
    }
}

async fn load_guild(
    id: GuildId,
    database: Database,
    cache: Arc<Cache>,
    errors: Arc<ErrorLog>,
) -> Result<GuildSettings, LoadError> {
    let key = id.to_string();
    let (plan, saved) = tokio::try_join!(
        Plan::load(&database, &key),
        queries::guild(&database, &key, &DEFAULT)
    )?;

    // Large settings take long enough to check that other work would wait for them.
    let reading = spawn_blocking(move || {
        let build = |data| {
            let (cache, errors) = (Arc::clone(&cache), Arc::clone(&errors));
            GuildSettings::new(id, data, plan.clone(), cache, errors)
        };
        let problem = match repaint_config::Guild::read(saved) {
            Ok(data) => match build(data) {
                Ok(settings) => return settings,
                Err(error) => format!("a message can't be used, at {}", place(&error.path)),
            },
            Err(issues) => {
                errors.record(Report::new(
                    id,
                    Problem::InvalidConfiguration,
                    "Load the saved guild configuration.",
                ));
                describe(&issues)
            }
        };

        error!("Server {id}'s settings are broken, so it gets the defaults: {problem}.");
        #[expect(clippy::expect_used, reason = "a test compiles the defaults")]
        let mut settings = build(initial()).expect("the defaults can be used");
        settings.is_broken = true;
        settings
    });
    reading.await.map_err(|_| LoadError::Crashed)
}

async fn load_user(
    id: UserId,
    database: Database,
    cache: Arc<Cache>,
) -> Result<UserSettings, LoadError> {
    let saved = queries::user(&database, &id.to_string()).await?;

    let problem = match saved.map(repaint_config::user::User::read) {
        None => None,
        Some(Ok(data)) => match UserSettings::new(data, Arc::clone(&cache)) {
            Ok(settings) => return Ok(settings),
            Err(error) => Some(format!(
                "a message can't be used, at {}",
                place(&error.path)
            )),
        },
        Some(Err(issues)) => Some(describe(&issues)),
    };
    if let Some(problem) = problem {
        error!("User {id}'s settings are broken, so they get the defaults: {problem}.");
    }
    #[expect(clippy::expect_used, reason = "a test compiles the defaults")]
    Ok(UserSettings::new(initial(), cache).expect("the defaults can be used"))
}

/// Says where settings are wrong. What's wrong could quote them, so it's left out.
fn describe(issues: &[Issue]) -> String {
    let places: Vec<_> = issues
        .iter()
        .take(5)
        .map(|issue| place(&issue.path))
        .collect();
    let count = log::plural(issues.len() as u64, "problem", "problems");
    format!("{count}, at {}", places.join(", "))
}

fn place(path: &[PathPart]) -> String {
    let parts: Vec<_> = path
        .iter()
        .map(|part| match part {
            PathPart::Key(key) => key.clone(),
            PathPart::Index(index) => index.to_string(),
        })
        .collect();
    parts.join(".")
}

/// Tells the media service about servers' settings through Redis, in the order they changed.
pub async fn publish_media_settings(
    mut redis: redis::aio::ConnectionManager,
    namespace: String,
    mut changed: mpsc::UnboundedReceiver<MediaSettings>,
) {
    while let Some(settings) = changed.recv().await {
        let id = settings.guild_id;
        let result = match rmp_serde::to_vec(&(settings.saves_files, settings.max_bytes)) {
            Ok(value) => redis
                .set(format!("{namespace}:media:guild:{id}"), value)
                .await
                .map_err(|error| error.to_string()),
            Err(error) => Err(error.to_string()),
        };
        if let Err(problem) = result {
            warning!("The media service wasn't told about server {id}'s settings: {problem}.");
        }
    }
}
