use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
    time::Duration,
};

use diesel_async::AsyncConnection;
use jiff::Timestamp;
use repaint_config::{Guild, commands::Menu, moderation::InfractionKind};
use repaint_database::Database;
use repaint_responses::Object;
use repaint_service::{error, info, log};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio::{
    sync::{Notify, mpsc},
    task_local,
    time::{Instant, sleep_until},
};
use twilight_model::id::{
    Id,
    marker::{ApplicationMarker, CommandMarker},
};

use super::{AnyCommand, Failure, Flag, queries};
use crate::lib::{
    cache::{Cache, Me},
    discord::{Discord, DiscordError},
    settings::{GuildSettings, Loaded, Settings},
    utils::{self, GuildId, UserId, lock},
};

/// How long a server's settings have to stay the same before its commands are registered, since
/// Discord allows few registrations.
const SETTLE: Duration = Duration::from_millis(if cfg!(test) { 50 } else { 5_000 });

/// Registers each server's commands with Discord. They differ, since servers turn commands off
/// and make their own.
pub struct Registration {
    cache: Arc<Cache>,
    database: Database,
    discord: Arc<Discord>,
    settings: Arc<Settings>,
    deployments: Mutex<HashMap<GuildId, Arc<Deployment>>>,
    queue: Mutex<Queue>,
    added: Notify,
}

/// The commands that are registered in a server.
struct Deployment {
    hash: String,
    ids: HashMap<String, Id<CommandMarker>>,
    deployed_at: Timestamp,
}

impl From<queries::Row> for Deployment {
    fn from(row: queries::Row) -> Self {
        Self {
            hash: row.hash,
            ids: serde_json::from_value(row.ids).unwrap_or_default(),
            deployed_at: row.deployed_at,
        }
    }
}

/// What to register commands for. None removes the ones that are registered everywhere, which
/// would otherwise show next to the servers' own.
type Target = Option<GuildId>;

/// What waits to be registered.
#[derive(Default)]
struct Queue {
    waiting: Vec<Waiting>,
    /// When Discord limits every registration, until when.
    paused_until: Option<Instant>,
}

struct Waiting {
    target: Target,
    ready_at: Instant,
    /// Whether someone just saved the settings, and so waits for it.
    is_save: bool,
}

impl Queue {
    fn add(&mut self, target: Target, ready_at: Instant, is_save: bool) {
        let known = self.waiting.iter_mut().find(|entry| entry.target == target);
        match known {
            Some(entry) => {
                // One that Discord limited keeps waiting, however often its settings are saved.
                entry.ready_at = entry.ready_at.max(ready_at);
                entry.is_save |= is_save;
            }
            None => self.waiting.push(Waiting {
                target,
                ready_at,
                is_save,
            }),
        }
    }

    /// Takes what's next, saves first, or gets when to look again.
    fn next(&mut self, now: Instant) -> Result<Waiting, Option<Instant>> {
        if let Some(paused) = self.paused_until.filter(|until| *until > now) {
            return Err(Some(paused));
        }

        let is_ready = |entry: &Waiting| entry.ready_at <= now;
        let next = self
            .waiting
            .iter()
            .position(|entry| is_ready(entry) && entry.is_save)
            .or_else(|| self.waiting.iter().position(is_ready));

        match next {
            Some(index) => Ok(self.waiting.remove(index)),
            None => Err(self.waiting.iter().map(|entry| entry.ready_at).min()),
        }
    }
}

impl Registration {
    pub fn new(
        cache: Arc<Cache>,
        database: Database,
        discord: Arc<Discord>,
        settings: Arc<Settings>,
    ) -> Self {
        let mut queue = Queue::default();
        queue.add(None, Instant::now() + SETTLE, false);
        Self {
            cache,
            database,
            discord,
            settings,
            deployments: Mutex::default(),
            queue: Mutex::new(queue),
            added: Notify::new(),
        }
    }

    /// Gets the ID Discord gave a server's command, or none when it isn't registered yet.
    pub async fn command_id(
        &self,
        guild_id: GuildId,
        name: &str,
    ) -> Result<Option<Id<CommandMarker>>, Failure> {
        let deployment = self.deployment(guild_id).await?;
        Ok(deployment.and_then(|deployment| deployment.ids.get(name).copied()))
    }

    async fn deployment(&self, guild_id: GuildId) -> Result<Option<Arc<Deployment>>, Failure> {
        if let Some(known) = lock(&self.deployments).get(&guild_id) {
            return Ok(Some(Arc::clone(known)));
        }
        let Some(me) = self.cache.me() else {
            return Ok(None);
        };

        let application = me.application_id.to_string();
        let guild = guild_id.to_string();

        let mut connection = self.database.get().await?;
        let row = queries::guild_deployment(&mut connection, &application, &guild).await?;

        // A registration may have finished meanwhile, which is newer.
        Ok(row.map(|row| {
            let mut deployments = lock(&self.deployments);
            let known = deployments.entry(guild_id);
            Arc::clone(known.or_insert_with(|| Arc::new(row.into())))
        }))
    }

    /// Registers a server's commands if they aren't the ones its settings ask for.
    ///
    /// # Arguments
    ///
    /// * `is_save` - Whether someone just saved the settings, and so waits for it.
    pub async fn check(&self, guild_id: GuildId, is_save: bool) -> Result<(), Failure> {
        let settings = self.settings.guild(guild_id).await?;

        // Its owner didn't choose the defaults it has for now, so its commands stay.
        if settings.is_broken {
            return Ok(());
        }

        let deployment = self.deployment(guild_id).await?;
        let is_current = deployment.is_some_and(|deployment| {
            deployment.hash == hash(&registrations(&settings))
                && !self.has_rejoined_since(guild_id, deployment.deployed_at)
        });

        if !is_current {
            lock(&self.queue).add(Some(guild_id), Instant::now() + SETTLE, is_save);
            self.added.notify_one();
        }

        Ok(())
    }

    /// Checks every server Repaint is in.
    pub async fn check_all(&self) {
        for guild_id in self.cache.guild_ids() {
            if let Err(failure) = self.check(guild_id, false).await {
                error!("Server {guild_id}'s commands couldn't be checked: {failure}.");
            }
        }
    }

    /// Checks each server whose settings were loaded, for as long as the program runs.
    pub async fn follow(&self, mut loaded: mpsc::UnboundedReceiver<Loaded>) {
        while let Some((guild_id, is_save)) = loaded.recv().await {
            if let Err(failure) = self.check(guild_id, is_save).await {
                error!("Server {guild_id}'s commands couldn't be checked: {failure}.");
            }
        }
    }

    /// Registers what's waiting, for as long as the program runs.
    pub async fn run(&self) {
        loop {
            // Nothing can be registered before Discord says who the bot is.
            let next = lock(&self.queue).next(Instant::now());
            let me = self.cache.me();
            let entry = match (next, me) {
                (Ok(entry), Some(me)) => (entry, me),
                (Ok(entry), None) => {
                    lock(&self.queue).add(entry.target, Instant::now() + SETTLE, entry.is_save);
                    continue;
                }
                (Err(Some(until)), _) => {
                    tokio::select! {
                        () = sleep_until(until) => {}
                        () = self.added.notified() => {}
                    }
                    continue;
                }
                (Err(None), _) => {
                    self.added.notified().await;
                    continue;
                }
            };

            let (
                Waiting {
                    target, is_save, ..
                },
                me,
            ) = entry;

            let result = match target {
                Some(guild_id) => self.register(&me, guild_id).await,
                None => self.remove_globals(me.application_id).await,
            };

            match result {
                Ok(()) => {}
                Err(Failure::Discord(DiscordError::RateLimited {
                    wait, is_global, ..
                })) => {
                    let until = Instant::now() + wait;
                    let mut queue = lock(&self.queue);
                    if is_global {
                        queue.paused_until = Some(until);
                    }
                    queue.add(target, until, is_save);
                }
                Err(failure) => match target {
                    Some(id) => error!("Server {id}'s commands weren't registered: {failure}."),
                    None => error!("The global commands weren't removed: {failure}."),
                },
            }
        }
    }

    async fn register(&self, me: &Me, guild_id: GuildId) -> Result<(), Failure> {
        // Repaint may have left while the server waited its turn.
        if self.cache.guild(guild_id).is_none() {
            return Ok(());
        }

        let settings = self.settings.guild(guild_id).await?;
        let commands = registrations(&settings);
        let hash = hash(&commands);
        let application = me.application_id.to_string();
        let guild = guild_id.to_string();

        let mut connection = self.database.get().await?;
        let (deployment, is_new) = connection
            .transaction(async |connection| -> Result<_, Failure> {
                utils::lock_key(connection, &format!("{application}:{guild}")).await?;
                let known = queries::guild_deployment(connection, &application, &guild).await?;
                if let Some(known) = known.filter(|known| {
                    known.hash == hash && !self.has_rejoined_since(guild_id, known.deployed_at)
                }) {
                    return Ok((known, false));
                }

                let discord = &self.discord;
                let ids = discord
                    .register_commands(me.application_id, guild_id, &commands)
                    .await?
                    .into_iter()
                    .map(|(name, id)| (name, id.to_string().into()));
                let row = queries::Row {
                    hash,
                    ids: Value::Object(ids.collect()),
                    deployed_at: Timestamp::now(),
                };
                let commands = Value::Array(commands.clone());
                queries::save_guild_deployment(connection, &application, &guild, &commands, &row)
                    .await?;

                Ok((row, true))
            })
            .await?;

        lock(&self.deployments).insert(guild_id, Arc::new(deployment.into()));

        if is_new {
            let count = log::plural(commands.len() as u64, "command", "commands");
            info!("Registered {count} in server {guild_id}.");
        }

        Ok(())
    }

    async fn remove_globals(&self, id: Id<ApplicationMarker>) -> Result<(), Failure> {
        let hash = hash(&[]);
        let application = id.to_string();

        let mut connection = self.database.get().await?;
        let is_new = connection
            .transaction(async |connection| -> Result<_, Failure> {
                utils::lock_key(connection, &application).await?;
                let known = queries::global_hash(connection, &application).await?;
                if known.as_ref() == Some(&hash) {
                    return Ok(false);
                }
                self.discord.remove_global_commands(id).await?;
                queries::save_no_globals(connection, &application, &hash).await?;
                Ok(true)
            })
            .await?;

        if is_new {
            info!("Removed the global commands.");
        }

        Ok(())
    }

    /// Whether Repaint left and came back, which removed its commands.
    fn has_rejoined_since(&self, guild_id: GuildId, time: Timestamp) -> bool {
        let member = self
            .cache
            .me()
            .and_then(|me| self.cache.member(guild_id, me.user.id));
        let joined_at = member.and_then(|member| member.joined_at);
        // The database keeps milliseconds.
        joined_at.is_some_and(|joined| joined.as_micros() / 1_000 > time.as_millisecond())
    }
}

/// Describes the commands that are on in a server, by name.
fn registrations(settings: &GuildSettings) -> Vec<Value> {
    let mut commands: Vec<_> = settings
        .commands()
        .filter(|command| settings.data.is_command_on(command.name()))
        .collect();
    commands.sort_by(|one, other| one.name().cmp(other.name()));
    let commands = commands.iter();

    commands
        .map(|command| guild_registration(command, &settings.data))
        .collect()
}

/// Hashes commands the way the TypeScript version does, so neither registers what the other did.
fn hash(commands: &[Value]) -> String {
    let mut commands = Value::Array(commands.to_vec());
    commands.sort_all_objects();
    let hash = Sha256::digest(commands.to_string());
    hash.iter().map(|byte| format!("{byte:02x}")).collect()
}

// How commands are written, for the help command and the messages that explain one.

const SUBCOMMAND: u64 = 1;
const SUBCOMMAND_GROUP: u64 = 2;
const ATTACHMENT: u64 = 11;

task_local! {
    /// The command that's running, and whether it was typed as a message.
    pub(super) static RUNNING: (AnyCommand, bool);
}

/// Gets what comes before a command's name in a message.
pub fn message_prefix(settings: &Guild, bot_id: UserId) -> String {
    match settings.commands.prefixes.first() {
        Some(prefix) => prefix.clone(),
        None => format!("<@{bot_id}> "),
    }
}

/// Adds how the command that's running is written, and how to get help with it. Outside a command
/// both stay empty.
pub fn running_usage(variables: &mut Object, settings: &Guild, bot_id: UserId) {
    let Ok((command, is_typed)) = RUNNING.try_with(Clone::clone) else {
        return;
    };

    let prefix = message_prefix(settings, bot_id);
    let lines = usage(&command, settings, &prefix, is_typed).join("\n");
    let help = if is_typed {
        format!("{prefix}help {}", command.name())
    } else {
        format!("/help command:{}", command.name())
    };

    let lines = if lines.is_empty() {
        Value::Null
    } else {
        lines.into()
    };
    variables.insert("command_usage".to_owned(), lines);
    variables.insert("command_help".to_owned(), help.into());
}

/// Gets how a command is written, with one line for each of its subcommands. It's nothing when it
/// can't be used that way.
///
/// # Arguments
///
/// * `is_typed` - Whether it's typed as a message.
pub fn usage(command: &AnyCommand, settings: &Guild, prefix: &str, is_typed: bool) -> Vec<String> {
    let name = command.name();
    if is_typed {
        if !command.can_be_typed() {
            return Vec::new();
        }
        if name == "help" {
            return vec![format!("{prefix}help [command]")];
        }
        if let AnyCommand::BuiltIn(command) = command
            && let Some(usage) = command.message_usage
        {
            return vec![format!("{prefix}{name} {usage}")];
        }
    } else if let Some(menu) = command.menu() {
        let menu = match menu {
            Menu::User => "Member",
            Menu::Message => "Message",
        };
        return vec![format!("{menu} menu → Apps → {name}")];
    }

    let mut options = options(command, settings);
    if !is_typed {
        // A message's arguments stay in the order they're read in.
        put_required_first(&mut options);
    }

    let start = if is_typed { prefix } else { "/" };
    let mut lines = Vec::new();
    add_lines(
        command,
        &format!("{start}{name}"),
        &options,
        is_typed,
        &mut lines,
    );

    lines
}

/// Describes a command the way it's registered in one server, whose settings can make some of its
/// options required.
pub fn guild_registration(command: &AnyCommand, settings: &Guild) -> Value {
    let mut registration = command.registration();
    if registration.get("options").is_some() {
        let mut options = options(command, settings);
        put_required_first(&mut options);
        registration["options"] = options.into();
    }
    registration
}

/// Gets a command's options, required where the server says so.
fn options(command: &AnyCommand, settings: &Guild) -> Vec<Value> {
    let mut options = command.options();
    require(&mut options, command.name(), settings);
    options
}

fn require(options: &mut [Value], command: &str, settings: &Guild) {
    for option in options {
        if let Some(inner) = option.get_mut("options").and_then(Value::as_array_mut) {
            require(inner, command, settings);
        } else if is_required_by_server(command, option["name"].as_str(), settings) {
            option["required"] = json!(true);
        }
    }
}

fn is_required_by_server(command: &str, option: Option<&str>, settings: &Guild) -> bool {
    match (option, command) {
        (Some("expiration"), "mute") => settings.infractions.defaults.mute_expiration.is_none(),
        (Some("reason"), "lock") => settings.lockdown.enforce_reason,
        (Some("reason"), "request") => settings.ban_requests.enforce_submission_reason,
        (Some("reason"), _) => {
            let action = match command {
                "warn" => InfractionKind::Warn,
                "mute" => InfractionKind::Mute,
                "kick" => InfractionKind::Kick,
                "ban" => InfractionKind::Ban,
                "unmute" => InfractionKind::Unmute,
                "unban" => InfractionKind::Unban,
                _ => return false,
            };

            settings.infractions.enforce_reason_on.contains(&action)
        }
        _ => false,
    }
}

fn put_required_first(options: &mut [Value]) {
    for option in options.iter_mut() {
        if let Some(inner) = option.get_mut("options").and_then(Value::as_array_mut) {
            put_required_first(inner);
        }
    }
    options.sort_by_key(|option| !is_required(option));
}

fn is_required(option: &Value) -> bool {
    option["required"] == true
}

fn add_lines(
    command: &AnyCommand,
    path: &str,
    options: &[Value],
    is_typed: bool,
    lines: &mut Vec<String>,
) {
    let name = |option: &Value| option["name"].as_str().unwrap_or_default().to_owned();
    let kind = |option: &Value| option["type"].as_u64().unwrap_or_default();

    let has_branches = options
        .iter()
        .any(|option| matches!(kind(option), SUBCOMMAND | SUBCOMMAND_GROUP));
    if has_branches {
        for option in options {
            let inner = option["options"].as_array().map_or(&[][..], Vec::as_slice);
            add_lines(
                command,
                &format!("{path} {}", name(option)),
                inner,
                is_typed,
                lines,
            );
        }

        return;
    }

    lines.push(command.with_flags(|flags| line(command, path, options, is_typed, flags)));
}

/// Writes how a command or one of its subcommands is used.
fn line(
    command: &AnyCommand,
    path: &str,
    options: &[Value],
    is_typed: bool,
    flags: &[Flag],
) -> String {
    let name = |option: &Value| option["name"].as_str().unwrap_or_default().to_owned();
    let mut parts = vec![path.to_owned()];
    for option in options {
        // A message has its files attached, not typed.
        if is_typed && option["type"] == ATTACHMENT {
            continue;
        }

        let name = name(option);
        let mut typed_flags = flags.iter().filter(|_| is_typed);
        let flag = typed_flags.find(|flag| flag.keys.contains(&name.as_str()));
        let written = match flag {
            Some(flag) if flag.takes_value => format!("--{} <{name}>", flag.keys[0]),
            Some(flag) => format!("--{}", flag.keys[0]),
            None => name,
        };
        parts.push(if is_required(option) {
            format!("<{written}>")
        } else {
            format!("[{written}]")
        });
    }

    if is_typed {
        let mut declared = Vec::new();
        add_names(&command.options(), &mut declared);
        for flag in flags {
            // A flag that stands for another subcommand's option belongs to that one only, and
            // this one's are there already.
            if flag
                .keys
                .iter()
                .any(|key| declared.iter().any(|name| name == key))
            {
                continue;
            }

            let value = if flag.takes_value { " <value>" } else { "" };
            parts.push(format!("[--{}{value}]", flag.keys[0]));
        }
    }

    parts.join(" ")
}

fn add_names(options: &[Value], names: &mut Vec<String>) {
    for option in options {
        names.extend(option["name"].as_str().map(str::to_owned));
        if let Some(inner) = option["options"].as_array() {
            add_names(inner, names);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn registers_saves_first_and_waits_for_limits() {
        let start = Instant::now();
        let at = |seconds| start + Duration::from_secs(seconds);
        let guild = |id| Some(Id::new(id));
        let mut queue = Queue::default();

        assert!(matches!(queue.next(at(0)), Err(None)));
        queue.add(guild(1), at(5), false);
        queue.add(guild(2), at(6), true);
        assert!(matches!(queue.next(at(1)), Err(Some(time)) if time == at(5)));
        assert_eq!(queue.next(at(7)).ok().unwrap().target, guild(2));

        // A limited one doesn't get its turn back by being saved.
        queue.add(guild(1), at(60), false);
        queue.add(guild(1), at(12), true);
        assert!(matches!(queue.next(at(20)), Err(Some(time)) if time == at(60)));

        queue.paused_until = Some(at(90));
        assert!(matches!(queue.next(at(61)), Err(Some(time)) if time == at(90)));
        let next = queue.next(at(91)).ok().unwrap();
        assert!(next.target == guild(1) && next.is_save);
    }
}
