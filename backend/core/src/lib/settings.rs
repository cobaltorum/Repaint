//! The settings of servers and users. They're loaded when they're first needed, and again after
//! the dashboard, a command, or another program changes them.

use std::{
    collections::HashMap,
    fs,
    hash::Hash,
    io,
    sync::{
        Arc, LazyLock, Mutex, MutexGuard,
        atomic::{AtomicU64, Ordering},
    },
    time::{SystemTime, UNIX_EPOCH},
};

use diesel_async::AsyncConnection;
use futures_util::{
    FutureExt,
    future::{BoxFuture, Shared},
};
use redis::AsyncTypedCommands;
use repaint_config::{
    AUTOMOD_VARIABLES, Guild, INFRACTION_VARIABLES, Issue, PathPart, Settings as _,
    guild::User,
    initial,
    instance::Instance,
    moderation::{InfractionAction, MessageAction, THRESHOLD_VARIABLES, ThresholdAction},
    tiers::{Limit, ServerLimits},
};
use repaint_database::{Database, Error, Notice};
use repaint_responses::{
    Compiled, Format, Kind, Object, Rendered, RenderedText, TemplateError, VariableError,
    Variables, compile, definition, variable_group,
};
use repaint_service::{environment, error, log, warning};
use serde_json::{Value, json};
use tokio::{sync::mpsc, task::spawn_blocking};
use twilight_model::id::Id;

use crate::lib::{
    automod::ServerRules,
    cache::Cache,
    custom_commands::CustomCommand,
    error_log::{ErrorLog, Problem, Report},
    handling::{Failure, Reply, running_usage},
    media,
    plans::Plan,
    utils::{GuildId, UserId, lock},
};

/// What the database announces when a server's settings or plan change.
pub const GUILD_CHANGED: &str = "config_updated";

/// What the database announces when a user's settings change.
pub const USER_CHANGED: &str = "user_config_updated";

/// The most users whose settings are kept.
const MAX_USERS: usize = 50_000;

/// What a server without settings starts with.
pub static DEFAULT: LazyLock<Value> = LazyLock::new(|| {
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
    loaded: mpsc::UnboundedSender<Loaded>,
}

/// A server whose settings were loaded, and whether that's because someone just saved them.
pub type Loaded = (GuildId, bool);

impl Settings {
    /// # Arguments
    ///
    /// * `media` - Gets what the media service needs whenever a server's settings are loaded.
    /// * `loaded` - Gets each server whose settings are loaded, since its commands depend on them.
    pub fn new(
        database: Database,
        cache: Arc<Cache>,
        errors: Arc<ErrorLog>,
        media: mpsc::UnboundedSender<MediaSettings>,
        loaded: mpsc::UnboundedSender<Loaded>,
    ) -> Self {
        Self {
            database,
            cache,
            errors,
            guilds: Arc::new(Kept::new(usize::MAX)),
            users: Arc::new(Kept::new(MAX_USERS)),
            media,
            loaded,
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
        let loaded = self.loaded.clone();
        let when_kept = move |settings: &GuildSettings| {
            // Nothing listens anymore while shutting down.
            let _ = media.send(MediaSettings {
                guild_id: id,
                saves_files: settings.data.transcripts.enabled,
                max_bytes: settings.limit(Limit::MediaFileBytes),
            });
            let _ = loaded.send((id, false));
        };

        let is_current = |settings: &GuildSettings| settings.plan.is_current();

        self.guilds.get(id, is_current, load, when_kept).await
    }

    /// Gets what a server has saved now, in case a change wasn't heard of yet.
    pub async fn latest_guild(&self, id: GuildId) -> Result<Arc<GuildSettings>, LoadError> {
        self.forget_guild(id);
        self.guild(id).await
    }

    pub fn forget_guild(&self, id: GuildId) {
        self.guilds.forget(id);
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
            |issues: Vec<Issue>| Failure::Other(format!("they're broken: {}", explain(&issues)));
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

    /// Replaces a server's settings, whatever they were.
    ///
    /// # Errors
    ///
    /// Returns an error when the database can't save them.
    pub async fn replace_guild(
        &self,
        id: GuildId,
        data: &repaint_config::Guild,
    ) -> Result<(), Failure> {
        let data = serde_json::to_value(data)
            .map_err(|error| Failure::Other(format!("can't be written: {error}")))?;
        let key = id.to_string();

        let mut connection = self.database.get().await?;
        connection
            .transaction(async |connection| queries::save_guild(connection, &key, &data).await)
            .await?;
        self.guilds.forget(id);

        Ok(())
    }

    /// Forgets what the database says has changed. A server's settings are loaded again right
    /// away, since the media service has to know of them too.
    pub fn handle(self: &Arc<Self>, notice: Notice) {
        let is_save = matches!(notice, Notice::Received { .. });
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
                match settings.guild(id).await {
                    Ok(_) if is_save => {
                        let _ = settings.loaded.send((id, true));
                    }
                    Ok(_) => {}
                    Err(error) => {
                        error!("Server {id}'s changed settings weren't loaded: {error}.");
                    }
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
            let cache = Arc::clone(&cache);
            let errors = Arc::clone(&errors);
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
                explain(&issues)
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

    let problem = match saved.map(repaint_config::guild::User::read) {
        None => None,
        Some(Ok(data)) => match UserSettings::new(&data, Arc::clone(&cache)) {
            Ok(settings) => return Ok(settings),
            Err(error) => Some(format!(
                "a message can't be used, at {}",
                place(&error.path)
            )),
        },
        Some(Err(issues)) => Some(explain(&issues)),
    };

    if let Some(problem) = problem {
        error!("User {id}'s settings are broken, so they get the defaults: {problem}.");
    }

    #[expect(clippy::expect_used, reason = "a test compiles the defaults")]
    Ok(UserSettings::new(&initial(), cache).expect("the defaults can be used"))
}

/// Says where settings are wrong. What's wrong could quote them, so it's left out.
fn explain(issues: &[Issue]) -> String {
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

// One server's settings, and the messages it gets.

/// Repaint's own mistake in sending a message.
#[derive(Debug, PartialEq, Eq, thiserror::Error)]
pub enum RenderError {
    #[error("there's no message \"{0}\"")]
    Unknown(String),
    #[error("the message \"{0}\" {1}")]
    Variable(String, VariableError),
}

/// A server's settings. They don't change; a server that saves gets new ones.
pub struct GuildSettings {
    pub id: GuildId,
    pub data: Guild,
    pub plan: Plan,
    /// Whether these are the defaults, since what the server saved can't be used.
    pub is_broken: bool,
    /// Its automod rules and blocked names, ready to be used.
    pub automod: ServerRules,
    /// The commands it built, as far as they're on and its plan reaches.
    pub custom: Vec<Arc<CustomCommand>>,
    messages: Messages,
    cache: Arc<Cache>,
    errors: Arc<ErrorLog>,
}

impl GuildSettings {
    pub fn new(
        id: GuildId,
        data: Guild,
        plan: Plan,
        cache: Arc<Cache>,
        errors: Arc<ErrorLog>,
    ) -> Result<Self, TemplateError> {
        let custom = CustomCommand::all(&data, plan.limits.get(Limit::CustomCommands));
        Ok(Self {
            id,
            custom,
            messages: Messages::compile(&data, &plan.limits)?,
            data,
            plan,
            is_broken: false,
            automod: ServerRules::default(),
            cache,
            errors,
        })
    }

    pub fn limit(&self, limit: Limit) -> i64 {
        self.plan.limits.get(limit)
    }

    /// Holds a setting to what the server's plan allows.
    pub fn clamp(&self, limit: Limit, value: i64) -> i64 {
        value.min(self.limit(limit))
    }

    /// Fills in one of Repaint's messages, in the server's version if it has one.
    pub fn render(&self, key: &str, variables: Object) -> Result<Rendered, RenderError> {
        self.fill(self.response(key)?, key, variables)
    }

    /// Fills in one of Repaint's messages as the answer to a command or button.
    pub fn reply(&self, key: &str, variables: Object) -> Result<Reply, Failure> {
        let kind = definition(key).map_or(Kind::Normal, |definition| definition.kind);
        Ok(Reply::new(self.render(key, variables)?, kind))
    }

    /// Fills in one of Repaint's messages as it is without the server's changes.
    pub fn render_default(&self, key: &str, variables: Object) -> Result<Rendered, RenderError> {
        self.fill(default_response(key)?, key, variables)
    }

    /// Fills in the text of a file.
    pub fn render_text(&self, key: &str, variables: Object) -> Result<RenderedText, RenderError> {
        self.fill_text(self.response(key)?, key, variables)
    }

    /// Fills in the text of a file as it is without the server's changes.
    pub fn render_text_default(
        &self,
        key: &str,
        variables: Object,
    ) -> Result<RenderedText, RenderError> {
        self.fill_text(default_response(key)?, key, variables)
    }

    /// Fills in a message that an automod rule sends, unless the server deleted it or its plan
    /// doesn't reach that far.
    pub fn render_automod(
        &self,
        id: &str,
        variables: Object,
    ) -> Result<Option<Rendered>, RenderError> {
        let message = self.messages.automod.get(id);
        message
            .map(|message| self.fill(message, &format!("automod.{id}"), variables))
            .transpose()
    }

    /// Fills in a message of one of the server's own commands.
    pub fn render_custom(
        &self,
        message: &Compiled,
        key: &str,
        variables: Object,
    ) -> Result<Rendered, RenderError> {
        self.fill(message, key, variables)
    }

    /// Fills in a message sent after a punishment.
    ///
    /// # Arguments
    ///
    /// * `place` - Where it is in the settings: `Warn:0`, or `threshold:<ID>:0`.
    pub fn render_infraction(
        &self,
        place: &str,
        variables: Object,
    ) -> Result<Option<Rendered>, RenderError> {
        let message = self.messages.infractions.get(place);
        message
            .map(|message| self.fill(message, &format!("infractions.actions.{place}"), variables))
            .transpose()
    }

    /// Whether a message comes with one of its files, which servers can take out.
    pub fn has_attachment(&self, key: &str, attachment: &str) -> bool {
        let overrides = &self.data.responses.overrides;
        let response = overrides.iter().find(|response| response.key == key);
        let removed = response.and_then(|response| response.removed_attachments.as_ref());
        !removed.is_some_and(|removed| removed.iter().any(|name| name == attachment))
    }

    fn response(&self, key: &str) -> Result<&Compiled, RenderError> {
        match self.messages.overrides.get(key) {
            Some(own) => Ok(own),
            None => default_response(key),
        }
    }

    /// Fills in a message. One that had to be cut still sends, and the server's error log says
    /// which needs a length.
    fn fill(
        &self,
        message: &Compiled,
        key: &str,
        mut variables: Object,
    ) -> Result<Rendered, RenderError> {
        self.add_common(message, key, &mut variables);
        let rendered = message
            .render(&variables)
            .map_err(|error| RenderError::Variable(key.to_owned(), error))?;

        if let Rendered::Ready {
            shortened: true, ..
        } = rendered
        {
            self.errors.record(Report {
                response_key: Some(key),
                ..Report::new(
                    self.id,
                    Problem::ResponseShortened,
                    "Send a response that was too long for Discord.",
                )
            });
        }

        Ok(rendered)
    }

    fn fill_text(
        &self,
        message: &Compiled,
        key: &str,
        mut variables: Object,
    ) -> Result<RenderedText, RenderError> {
        self.add_common(message, key, &mut variables);
        message
            .render_text(&variables)
            .map_err(|error| RenderError::Variable(key.to_owned(), error))
    }

    fn add_common(&self, message: &Compiled, key: &str, variables: &mut Object) {
        let used = message.variables().keys();
        add(variables, used, &self.cache, self.id, key);

        let is_explained = ["command_usage", "command_help"]
            .iter()
            .any(|name| message.variables().contains_key(*name));

        if let Some(me) = self.cache.me().filter(|_| is_explained) {
            running_usage(variables, &self.data, me.user.id);
        }
    }
}

/// Gets one of Repaint's messages without a server's changes.
pub fn default_response(key: &str) -> Result<&'static Compiled, RenderError> {
    definition(key)
        .map(|definition| definition.compiled())
        .ok_or_else(|| RenderError::Unknown(key.to_owned()))
}

// What a member set for themselves, in every server.

/// The one message members can change.
const NOTIFICATION: &str = "highlights.notification";

/// A user's settings.
pub struct UserSettings {
    notification: Option<Compiled>,
    cache: Arc<Cache>,
}

impl UserSettings {
    pub fn new(data: &User, cache: Arc<Cache>) -> Result<Self, TemplateError> {
        let own = data.highlights.notification.as_ref();
        let notification = own
            .zip(definition(NOTIFICATION))
            .map(|(own, definition)| {
                compile(
                    own.template.as_ref().unwrap_or(&definition.template),
                    &definition.variables,
                    definition.kind,
                    definition.format,
                    own.enabled,
                )
            })
            .transpose()?;

        Ok(Self {
            notification,
            cache,
        })
    }

    /// Fills in the message that tells the user about a highlight in a server.
    pub fn render_notification(
        &self,
        guild_id: GuildId,
        mut variables: Object,
    ) -> Result<Rendered, RenderError> {
        let message = match &self.notification {
            Some(own) => own,
            None => default_response(NOTIFICATION)?,
        };
        let used = message.variables().keys();
        add(&mut variables, used, &self.cache, guild_id, NOTIFICATION);

        message
            .render(&variables)
            .map_err(|error| RenderError::Variable(NOTIFICATION.to_owned(), error))
    }
}

// What whoever runs this copy of Repaint sets, in `repaint.config.yml`.

const FILE: &str = "repaint.config.yml";

/// Reads the file from the folder Repaint runs in, or its contents from REPAINT_CONFIG for hosts
/// that can't mount a file.
///
/// # Errors
///
/// Returns what to fix when it's missing or wrong.
pub fn load() -> Result<Instance, String> {
    let text = match environment::text("REPAINT_CONFIG") {
        Some(text) => text,
        None => fs::read_to_string(FILE).map_err(|error| match error.kind() {
            io::ErrorKind::NotFound => {
                format!("{FILE} is missing. Copy repaint.config.example.yml to it.")
            }
            _ => format!("{FILE} can't be read: {error}."),
        })?,
    };

    read(&text)
}

/// The settings as the example has them.
#[cfg(test)]
pub fn example() -> Instance {
    read(include_str!("../../../../repaint.config.example.yml")).unwrap()
}

fn read(text: &str) -> Result<Instance, String> {
    let settings: Value = serde_saphyr::from_str(text)
        .map_err(|error| format!("{FILE} can't be read: {}.", error.without_snippet()))?;

    Instance::read(settings).map_err(|issues| {
        let problems: Vec<_> = issues
            .iter()
            .map(|issue| format!("{}: {}", place(&issue.path), issue.message))
            .collect();
        format!("{FILE} has mistakes. {}", problems.join(" "))
    })
}

// The messages a server wrote itself, ready to fill in.

/// A server's own messages.
#[derive(Default)]
pub struct Messages {
    /// Its versions of Repaint's messages, by key.
    pub overrides: HashMap<String, Compiled>,
    /// By the ID its settings give them.
    pub automod: HashMap<String, Compiled>,
    /// Those sent after punishments, by their place: `Warn:0`, or `threshold:<ID>:0`.
    pub infractions: HashMap<String, Compiled>,
}

impl Messages {
    pub fn compile(settings: &Guild, limits: &ServerLimits) -> Result<Self, TemplateError> {
        let mut messages = Self::default();

        for response in &settings.responses.overrides {
            // The settings' own checks already refuse a key that doesn't exist.
            let Some(definition) = definition(&response.key) else {
                continue;
            };

            let compiled = compile(
                &response.template,
                &definition.variables,
                definition.kind,
                definition.format,
                response.enabled,
            )?;

            messages.overrides.insert(response.key.clone(), compiled);
        }

        let allowed = limits.get(Limit::AutomodMessages) as usize;
        for message in settings.automod.messages.iter().take(allowed) {
            let compiled = compile_message(&message.template, &AUTOMOD_VARIABLES)?;
            messages.automod.insert(message.id.clone(), compiled);
        }

        messages.compile_infractions(settings)?;

        Ok(messages)
    }

    fn compile_infractions(&mut self, settings: &Guild) -> Result<(), TemplateError> {
        let actions = &settings.infractions.actions;
        let with_roles = [
            ("Warn", &actions.Warn),
            ("Mute", &actions.Mute),
            ("Unmute", &actions.Unmute),
        ];
        let with_roles = with_roles.into_iter().flat_map(|(punishment, actions)| {
            actions
                .iter()
                .enumerate()
                .filter_map(move |(index, action)| match action {
                    InfractionAction::CreateMessage(message) => {
                        Some((punishment, index, &message.template))
                    }
                    _ => None,
                })
        });

        let messages = [
            ("Kick", &actions.Kick),
            ("Ban", &actions.Ban),
            ("Unban", &actions.Unban),
        ];
        let messages = messages.into_iter().flat_map(|(punishment, actions)| {
            actions.iter().enumerate().map(move |(index, action)| {
                let MessageAction::CreateMessage(message) = action;
                (punishment, index, &message.template)
            })
        });

        for (punishment, index, template) in with_roles.chain(messages) {
            let compiled = compile_message(template, &INFRACTION_VARIABLES)?;
            self.infractions
                .insert(format!("{punishment}:{index}"), compiled);
        }

        for threshold in &settings.infractions.thresholds {
            for (index, action) in threshold.actions.iter().enumerate() {
                let template = match action {
                    ThresholdAction::CreateMessage(message) => &message.template,
                    ThresholdAction::DirectMessage(message) => &message.template,
                    _ => continue,
                };
                let compiled = compile_message(template, &THRESHOLD_VARIABLES)?;
                self.infractions
                    .insert(format!("threshold:{}:{index}", threshold.id), compiled);
            }
        }

        Ok(())
    }
}

fn compile_message(template: &Object, variables: &Variables) -> Result<Compiled, TemplateError> {
    compile(template, variables, Kind::Normal, Format::Message, true)
}

// The variables every message can use, about the server, the bot, and the time.

/// Adds the common variables when the message uses any of them.
pub fn add(
    variables: &mut Object,
    used: impl IntoIterator<Item = impl AsRef<str>>,
    cache: &Cache,
    guild_id: GuildId,
    key: &str,
) {
    let common = variable_group("common");
    let is_common = |name: &str| common.is_some_and(|common| common.contains_key(name));
    if used.into_iter().any(|name| is_common(name.as_ref())) {
        variables.extend(describe_id(cache, guild_id, key));
    }
}

/// Describes the server, the bot, and the time.
pub fn describe_id(cache: &Cache, guild_id: GuildId, key: &str) -> Object {
    let guild = cache.guild(guild_id);
    let guild = guild.as_deref();
    let now = SystemTime::now();

    let variables = json!({
        "response_key": key,
        "response_namespace": key.split('.').next(),
        "guild_id": guild_id.to_string(),
        "guild_name": guild.map(|guild| &guild.name),
        "guild_description": guild.and_then(|guild| guild.description.as_ref()),
        "guild_owner_id": guild.map(|guild| guild.owner_id.to_string()),
        "guild_icon_url": guild.and_then(media::guild_icon),
        "guild_banner_url": guild.and_then(media::guild_banner),
        // The TypeScript version reads a count that Discord doesn't send with its events, so
        // it's always empty there too.
        "guild_member_count": null,
        "guild_boost_count": guild.and_then(|guild| guild.premium_subscription_count),
        "guild_boost_level": guild.map(|guild| guild.premium_tier),
        "guild_locale": guild.map(|guild| &guild.preferred_locale),
        "guild_rules_channel_id": guild
            .and_then(|guild| guild.rules_channel_id)
            .map(|id| id.to_string()),
        "guild_system_channel_id": guild
            .and_then(|guild| guild.system_channel_id)
            .map(|id| id.to_string()),
        "current_timestamp": log::timestamp(now),
        "current_unix_timestamp": now.duration_since(UNIX_EPOCH).unwrap_or_default().as_secs(),
        // These are filled in while a command runs.
        "command_usage": null,
        "command_help": null,
    });
    let Value::Object(mut variables) = variables else {
        return Object::new();
    };

    // Without these a message that names the bot fails to render, but nothing is sent before
    // Discord says who the bot is.
    if let Some(me) = cache.me() {
        let bot = &me.user;
        variables.insert("bot_id".to_owned(), bot.id.to_string().into());
        variables.insert("bot_username".to_owned(), (*bot.username).into());
        variables.insert("bot_display_name".to_owned(), bot.display_name().into());
        variables.insert("bot_mention".to_owned(), format!("<@{}>", bot.id).into());
        variables.insert("bot_avatar_url".to_owned(), media::avatar(bot).into());
        variables.insert("bot_banner_url".to_owned(), media::user_banner(bot).into());
    }

    variables
}

// Values that are loaded once and kept until they change.

/// Why settings couldn't be loaded.
#[derive(Clone, Debug, thiserror::Error)]
pub enum LoadError {
    #[error("the settings can't be loaded: {0}")]
    Database(Arc<Error>),
    #[error("loading the settings crashed")]
    Crashed,
}

impl From<Error> for LoadError {
    fn from(error: Error) -> Self {
        Self::Database(Arc::new(error))
    }
}

type Loading<Value> = Shared<BoxFuture<'static, Result<Arc<Value>, LoadError>>>;

enum Slot<Value> {
    Ready(Arc<Value>),
    /// Everyone who asks meanwhile waits for the same load. The number tells it from later ones.
    Loading(u64, Loading<Value>),
}

/// Values by key.
pub struct Kept<Key, Value> {
    slots: Mutex<HashMap<Key, Slot<Value>>>,
    loads: AtomicU64,
    /// The most that are kept.
    capacity: usize,
}

impl<Key, Value> Kept<Key, Value>
where
    Key: Copy + Eq + Hash + Send + Sync + 'static,
    Value: Send + Sync + 'static,
{
    pub fn new(capacity: usize) -> Self {
        Self {
            slots: Mutex::default(),
            loads: AtomicU64::new(0),
            capacity,
        }
    }

    /// Gets a value, loading it when it isn't there or `is_current` says it's outdated.
    ///
    /// # Arguments
    ///
    /// * `when_kept` - Runs when the loaded value is kept, which it isn't when it was forgotten
    ///   while it loaded.
    pub async fn get<Load>(
        self: &Arc<Self>,
        key: Key,
        is_current: impl Fn(&Value) -> bool,
        load: impl FnOnce() -> Load,
        when_kept: impl FnOnce(&Value) + Send + 'static,
    ) -> Result<Arc<Value>, LoadError>
    where
        Load: Future<Output = Result<Value, LoadError>> + Send + 'static,
    {
        let loading = {
            let mut slots = self.lock();
            match slots.get(&key) {
                Some(Slot::Ready(value)) if is_current(value) => return Ok(Arc::clone(value)),
                Some(Slot::Loading(_, loading)) => loading.clone(),
                _ => {
                    // Starting over is rare, and simpler than knowing which was used last.
                    if slots.len() >= self.capacity {
                        slots.clear();
                    }
                    let number = self.loads.fetch_add(1, Ordering::Relaxed);
                    let loading = self.start(key, number, load(), when_kept);
                    slots.insert(key, Slot::Loading(number, loading.clone()));
                    loading
                }
            }
        };

        loading.await
    }

    /// Loads a value in a task of its own, so it finishes even if everyone stops waiting.
    fn start(
        self: &Arc<Self>,
        key: Key,
        number: u64,
        load: impl Future<Output = Result<Value, LoadError>> + Send + 'static,
        when_kept: impl FnOnce(&Value) + Send + 'static,
    ) -> Loading<Value> {
        let kept = Arc::clone(self);
        let task = tokio::spawn(async move {
            // A crash must not leave the slot waiting forever.
            let result = tokio::spawn(load)
                .await
                .unwrap_or(Err(LoadError::Crashed))
                .map(Arc::new);

            let mut slots = kept.lock();
            if matches!(slots.get(&key), Some(Slot::Loading(current, _)) if *current == number) {
                match &result {
                    Ok(value) => {
                        when_kept(value);
                        slots.insert(key, Slot::Ready(Arc::clone(value)));
                    }
                    Err(_) => {
                        slots.remove(&key);
                    }
                }
            }

            result
        });

        task.map(|result| result.unwrap_or(Err(LoadError::Crashed)))
            .boxed()
            .shared()
    }

    /// Forgets a value, so the next to ask loads it again. A load that already started isn't kept.
    pub fn forget(&self, key: Key) {
        self.lock().remove(&key);
    }

    pub fn forget_all(&self) -> Vec<Key> {
        self.lock().drain().map(|(key, _)| key).collect()
    }

    // Nothing panics halfway through a change, so what a poisoned lock holds is still right.
    fn lock(&self) -> MutexGuard<'_, HashMap<Key, Slot<Value>>> {
        lock(&self.slots)
    }
}

mod queries {
    use diesel::{
        ExpressionMethods, OptionalExtension, QueryDsl, QueryResult, sql_query, sql_types::Text,
    };
    use diesel_async::{AsyncPgConnection, RunQueryDsl};
    use repaint_database::{
        Database, Error,
        tables::{config, user_config},
    };
    use serde_json::Value;

    use super::GUILD_CHANGED;

    /// Gets a server's saved settings, saving `default` first when it has none.
    pub async fn guild(database: &Database, id: &str, default: &Value) -> Result<Value, Error> {
        let mut connection = database.get().await?;
        let saved = config::table.find(id).select(config::data);

        if let Some(found) = saved.first(&mut connection).await.optional()? {
            return Ok(found);
        }

        // Someone else may be saving them at the same time, so theirs are read back.
        diesel::insert_into(config::table)
            .values((config::id.eq(id), config::data.eq(default)))
            .on_conflict_do_nothing()
            .execute(&mut connection)
            .await?;

        Ok(saved.first(&mut connection).await?)
    }

    /// Gets a user's saved settings.
    pub async fn user(database: &Database, id: &str) -> Result<Option<Value>, Error> {
        let mut connection = database.get().await?;
        let saved = user_config::table.find(id).select(user_config::data);

        Ok(saved.first(&mut connection).await.optional()?)
    }

    /// Gets a server's saved settings, or `default`, and keeps others from saving them until the
    /// transaction ends.
    pub async fn lock_guild(
        connection: &mut AsyncPgConnection,
        id: &str,
        default: &Value,
    ) -> QueryResult<Value> {
        let saved: Option<Value> = config::table
            .find(id)
            .select(config::data)
            .for_update()
            .first(connection)
            .await
            .optional()?;
        Ok(saved.unwrap_or_else(|| default.clone()))
    }

    /// Saves a server's settings, and tells every program once the transaction ends.
    pub async fn save_guild(
        connection: &mut AsyncPgConnection,
        id: &str,
        data: &Value,
    ) -> QueryResult<()> {
        diesel::insert_into(config::table)
            .values((config::id.eq(id), config::data.eq(data)))
            .on_conflict(config::id)
            .do_update()
            .set(config::data.eq(data))
            .execute(connection)
            .await?;
        sql_query("SELECT pg_notify($1, $2)")
            .bind::<Text, _>(GUILD_CHANGED)
            .bind::<Text, _>(id)
            .execute(connection)
            .await
            .map(drop)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_the_example() {
        let instance = example();
        assert_eq!(instance.database.messages.ttl, 604_800_000.0);
        assert_eq!(instance.database.reports.expiration_job_interval, 300_000.0);
        assert!(instance.detection.jev.images);
    }

    #[test]
    fn says_what_is_wrong() {
        let error = read("database:\n  messages:\n    ttl: soon\n").unwrap_err();
        assert!(error.contains("database.messages.ttl"), "{error}");
        assert!(read("a: [").unwrap_err().contains("can't be read"));
    }
}
