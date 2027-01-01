//! Commands that servers build themselves, and what happens when someone uses them.

mod prompts;
mod queries;
mod run;

use std::{collections::HashMap, sync::Arc};

use repaint_config::{
    custom_commands::{
        Action, Argument, ArgumentType, CooldownScope, CustomCommand as Data, DONE_TEMPLATE,
        Leaderboard, Message, MessageKind, Order, Permission, Plan, Remember, StoreOperation,
        StoredScope, StoredValue,
    },
    expressions::to_text,
    json_number, revision,
    tiers::Limit,
};
use repaint_database::tables::CustomCommandRunStatus as Status;
use repaint_responses::{Compiled, Kind, Object, Rendered};
use repaint_service::error;
use repaint_text::{format_number, is_permanent, length, parse_duration, parse_number};
use serde_json::{Value, json};
use twilight_model::guild::Permissions;

use crate::{
    app::App,
    arguments::{Arguments, parse_channel_id, parse_role_id, parse_user_id},
    lib::{
        cache::{Channel, Member, User},
        handling::{Failure, Flag, IncomingMessage, Interaction, Replier, Reply},
        settings::GuildSettings,
        utils::{GuildId, UserId, cut},
        variables::{member_variables, object, user_variables, with_prefix},
    },
};
pub use prompts::{continue_sessions, press};
pub use queries::delete_old_runs;
pub use run::random;
use run::{End, Entry, Run, Start};

/// The most suggestions Discord shows for an option.
const MAX_SUGGESTIONS: usize = 25;

/// One of a server's own commands, ready to run.
pub struct CustomCommand {
    pub data: Data,
    /// Tells whether it changed since a prompt or schedule was saved.
    hash: String,
    plan: Vec<Plan>,
    /// The messages it has of its own, by kind, and after its argument's name for those that have
    /// one.
    messages: HashMap<String, Compiled>,
}

impl CustomCommand {
    fn new(data: &Data) -> Option<Self> {
        let mut messages = HashMap::new();
        let mut add = |name: String, kind: MessageKind, message: Option<&Message>| {
            let done = DONE_TEMPLATE.as_object();
            let template = match message {
                Some(Message::Template { template }) => Some(template),
                None if kind == MessageKind::Done => done,
                _ => None,
            };
            if let Some(template) = template {
                messages.insert(name, kind.compile(template).ok()?);
            }

            Some(())
        };

        for kind in [
            MessageKind::Cooldown,
            MessageKind::Failed,
            MessageKind::Done,
        ] {
            add(kind_name(kind), kind, own_message(data, kind))?;
        }

        for argument in &data.arguments {
            for (kind, message) in [
                (MessageKind::Missing, &argument.messages.missing),
                (MessageKind::Invalid, &argument.messages.invalid),
            ] {
                let name = format!("{}.{}", argument.name, kind_name(kind));
                add(name, kind, message.as_ref())?;
            }
        }

        Some(Self {
            hash: revision(&json!(data)),
            plan: data.plan().ok()?,
            messages,
            data: data.clone(),
        })
    }

    /// Gets the commands a server has on, as far as its plan reaches.
    pub fn all(settings: &repaint_config::Guild, limit: i64) -> Vec<Arc<Self>> {
        let commands = settings.commands.custom.iter();
        commands
            .take(usize::try_from(limit).unwrap_or_default())
            .filter(|command| command.enabled)
            .filter_map(|data| {
                let command = Self::new(data);
                if command.is_none() {
                    // Settings are only loaded once their commands passed the same checks.
                    error!("A custom command can't be used, though its settings were fine.");
                }
                command.map(Arc::new)
            })
            .collect()
    }

    pub fn name(&self) -> &str {
        &self.data.name
    }

    /// What members need to use it, unless the server says otherwise in Discord's settings.
    pub fn permissions(&self) -> Option<Permissions> {
        let own = self.data.permissions.iter();
        let needed = own.fold(Permissions::empty(), |all, one| all | permission(*one));
        (!needed.is_empty()).then_some(needed)
    }

    /// Hands over what its named arguments are typed as.
    pub fn with_flags<Answer>(&self, use_flags: impl FnOnce(&[Flag<'_>]) -> Answer) -> Answer {
        let named = self.data.arguments.iter().filter(|argument| argument.flag);
        let keys: Vec<_> = named.map(|argument| (argument, keys(argument))).collect();
        let flags: Vec<_> = keys
            .iter()
            .map(|(argument, keys)| match argument.r#type {
                ArgumentType::Boolean => Flag::switch(keys),
                _ => Flag::value(keys),
            })
            .collect();

        use_flags(&flags)
    }

    /// Gets the punishment it gives, for the help command: what it's called, its reason and how
    /// long it lasts. Those with variables in them only mean something while it runs.
    pub fn punishment(&self) -> Option<(String, Option<&str>, Option<&str>)> {
        let mut steps = self.data.steps.iter();
        let punish = steps.find_map(|step| match &step.action {
            Action::Punish(punish) => Some(punish),
            _ => None,
        })?;
        let shown = |text: &str| !text.is_empty() && !text.contains("${");

        Some((
            text_of(&json!(punish.action)),
            Some(punish.reason.as_str()).filter(|text| shown(text)),
            Some(punish.duration.as_str()).filter(|text| shown(text)),
        ))
    }

    /// Describes its options the way Discord takes them.
    pub fn options(&self) -> Vec<Value> {
        self.data.arguments.iter().map(option).collect()
    }

    /// Describes it the way Discord registers it.
    pub fn registration(&self) -> Value {
        let mut registration = json!({
            "name": self.name(),
            "type": 1,
            "description": self.data.description,
            "options": self.options(),
        });

        if let Some(permissions) = self.permissions() {
            registration["default_member_permissions"] = permissions.bits().to_string().into();
        }

        registration
    }

    /// Writes how it's typed, for the messages about its arguments.
    fn usage(&self) -> String {
        let arguments = self.data.arguments.iter().map(|argument| {
            let own = &argument.name;
            let name = match (argument.flag, argument.r#type) {
                (true, ArgumentType::Boolean) => format!("--{own}"),
                (true, kind) => format!("--{own} <{}>", text_of(&json!(kind))),
                (false, ArgumentType::Text) => format!("{own}..."),
                (false, _) => own.clone(),
            };

            if argument.required {
                format!(" <{name}>")
            } else {
                format!(" [{name}]")
            }
        });

        self.name().to_owned() + &arguments.collect::<String>()
    }

    /// Suggests keys of the table an argument is for.
    pub fn suggest(&self, settings: &GuildSettings, option: &str, typed: &str) -> Vec<Value> {
        let mut arguments = self.data.arguments.iter();
        let argument = arguments.find(|argument| argument.name == option);
        let table = argument.and_then(|argument| argument.autocomplete.as_deref());
        let typed = repaint_text::trim(typed).to_lowercase();

        let keys = table.into_iter().flat_map(|table| settings.table(table));
        let mut found: Vec<_> = keys
            .map(|entry| (entry.key.to_lowercase(), &entry.key))
            .filter(|(key, _)| key.contains(&typed))
            .collect();
        found.sort_by_key(|(key, _)| !key.starts_with(&typed));
        found.truncate(MAX_SUGGESTIONS);
        let found = found.into_iter();

        found
            .map(|(_, key)| json!({ "name": cut(key, 100), "value": cut(key, 100) }))
            .collect()
    }

    /// Fills in one of the messages about the command.
    ///
    /// # Arguments
    ///
    /// * `argument` - The argument it's about, which can have its own.
    fn message(
        &self,
        settings: &GuildSettings,
        kind: MessageKind,
        variables: Object,
        argument: Option<&Argument>,
    ) -> Result<Reply, Failure> {
        let mut name = kind_name(kind);
        let own = match argument {
            Some(argument) => {
                name = format!("{}.{name}", argument.name);
                match kind {
                    MessageKind::Missing => argument.messages.missing.as_ref(),
                    _ => argument.messages.invalid.as_ref(),
                }
            }
            None => own_message(&self.data, kind),
        };
        if let Some(Message::Response { response }) = own {
            return settings.reply(response, variables);
        }
        if let Some(compiled) = self.messages.get(&name) {
            let key = format!("custom_commands.{}.{}", self.name(), kind_name(kind));
            let message = settings.render_custom(compiled, &key, variables)?;
            return Ok(Reply::new(message, compiled.kind));
        }

        let default = kind.default_response();

        settings.reply(default.unwrap_or("command.failed"), variables)
    }

    /// Runs the command someone picked in Discord's command menu.
    pub async fn run_picked(
        self: &Arc<Self>,
        app: &Arc<App>,
        interaction: &Arc<Interaction>,
        settings: &Arc<GuildSettings>,
    ) -> Result<(), Failure> {
        let channel = match interaction.channel_id {
            Some(id) => app.discord.channel(settings.id, id).await?,
            None => None,
        };
        let Some(channel) = channel else {
            return Ok(());
        };

        let replier = Replier::to_interaction(app, settings, self.name(), interaction);
        let read = from_interaction(app, &self.data.arguments, interaction).await?;
        let executor = Arc::clone(&interaction.member);

        self.begin(app, settings, executor, channel, &replier, read)
            .await
    }

    /// Runs the command someone typed as a message.
    pub async fn run_typed(
        self: &Arc<Self>,
        app: &Arc<App>,
        message: &IncomingMessage,
        parameters: &str,
        settings: &Arc<GuildSettings>,
    ) -> Result<(), Failure> {
        let channel = app.cache.channel(settings.id, message.channel_id);
        let (Some(channel), Some(executor)) = (channel, &message.member) else {
            return Ok(());
        };

        let replier = Replier::to_message(app, settings, self.name(), message);
        let typed = self.with_flags(|flags| Arguments::new(settings.id, parameters, flags));
        let read = from_message(app, settings.id, &self.data.arguments, typed).await?;
        let executor = Arc::clone(executor);

        self.begin(app, settings, executor, channel, &replier, read)
            .await
    }

    async fn begin(
        self: &Arc<Self>,
        app: &Arc<App>,
        settings: &Arc<GuildSettings>,
        executor: Arc<Member>,
        channel: Arc<Channel>,
        replier: &Replier,
        read: Read<'_>,
    ) -> Result<(), Failure> {
        let mut variables = self.variables(app, settings, &executor);

        // Discord checked who may use it, or whoever read the message did.
        let refusal = match &read {
            Err(problem) => {
                let Problem {
                    argument, message, ..
                } = problem;
                let prefix = settings
                    .data
                    .commands
                    .prefixes
                    .first()
                    .map_or("/", String::as_str);

                variables.extend(object!({
                    "argument_name": argument.name,
                    "argument_description": argument.description,
                    "command_usage": format!("{prefix}{}", self.usage()),
                }));
                let kind = if problem.is_missing {
                    MessageKind::Missing
                } else {
                    variables.extend(object!({ "argument_problem": message }));
                    MessageKind::Invalid
                };

                let reply = self.message(settings, kind, variables, Some(argument))?;
                let why = format!("{}: {message}", argument.name);

                Some((Status::InvalidArguments, reply, why))
            }
            Ok(_) => match self.wait_until(app, settings, &executor, &channel).await? {
                Some(until) => {
                    let until = until.div_euclid(1_000) + i64::from(until % 1_000 > 0);
                    variables.extend(object!({ "cooldown_ends_timestamp": until }));
                    let reply = self.message(settings, MessageKind::Cooldown, variables, None)?;
                    let why = "The command was on cooldown.".to_owned();
                    Some((Status::CooledDown, reply, why))
                }
                None => None,
            },
        };

        let start = Start {
            app,
            settings,
            command: self,
            executor,
            channel,
            replier,
            values: read.unwrap_or_default(),
            loops: HashMap::new(),
            entry: Entry::Start,
        };
        if let Some((status, reply, why)) = refusal {
            if let Some(message) = reply.message {
                let _ = replier.answer(message, Some(true), Kind::Error).await;
            }
            start.finish().await;
            start.record(status, Some(&why), None, 0, 0);
            return Ok(());
        }

        start.run().await;

        Ok(())
    }

    /// Starts the command's cooldown, or gets when the one that's running ends.
    async fn wait_until(
        &self,
        app: &App,
        settings: &GuildSettings,
        executor: &Member,
        channel: &Channel,
    ) -> Result<Option<i64>, Failure> {
        let Some(cooldown) = &self.data.cooldown else {
            return Ok(None);
        };

        // Members with one of these roles, such as staff, don't wait.
        let mut roles = executor.roles.iter();
        if roles.any(|id| cooldown.bypass_roles.contains(&id.to_string())) {
            return Ok(None);
        }

        let subject = match cooldown.scope {
            CooldownScope::User => executor.id().to_string(),
            CooldownScope::Channel => channel.id.to_string(),
            CooldownScope::Guild => settings.id.to_string(),
        };

        queries::claim_cooldown(app, settings.id, self.name(), &subject, &cooldown.duration).await
    }

    /// What every message about the command can say.
    fn variables(&self, app: &App, settings: &GuildSettings, executor: &Member) -> Object {
        let mut variables = member_variables("executor", &app.cache, settings.id, executor);
        variables.extend(object!({ "command_name": self.name() }));
        variables
    }
}

/// Gets what a command says instead of one of the messages about it as a whole.
///
/// The other kinds can be set too, but the TypeScript version never sends those.
fn own_message(data: &Data, kind: MessageKind) -> Option<&Message> {
    match kind {
        MessageKind::Cooldown => data.messages.cooldown.as_ref(),
        MessageKind::Failed => data.messages.failed.as_ref(),
        MessageKind::Done => data.messages.done.as_ref(),
        _ => None,
    }
}

fn kind_name(kind: MessageKind) -> String {
    text_of(&json!(kind))
}

fn text_of(value: &Value) -> String {
    value.as_str().unwrap_or_default().to_owned()
}

/// What a named argument is typed as.
fn keys(argument: &Argument) -> Vec<&str> {
    let short = argument.short.as_deref();
    [Some(argument.name.as_str()), short]
        .into_iter()
        .flatten()
        .collect()
}

fn permission(permission: Permission) -> Permissions {
    match permission {
        Permission::Administrator => Permissions::ADMINISTRATOR,
        Permission::ManageGuild => Permissions::MANAGE_GUILD,
        Permission::ManageRoles => Permissions::MANAGE_ROLES,
        Permission::ManageChannels => Permissions::MANAGE_CHANNELS,
        Permission::ManageMessages => Permissions::MANAGE_MESSAGES,
        Permission::ManageNicknames => Permissions::MANAGE_NICKNAMES,
        Permission::ManageThreads => Permissions::MANAGE_THREADS,
        Permission::ModerateMembers => Permissions::MODERATE_MEMBERS,
        Permission::KickMembers => Permissions::KICK_MEMBERS,
        Permission::BanMembers => Permissions::BAN_MEMBERS,
        Permission::ViewAuditLog => Permissions::VIEW_AUDIT_LOG,
        Permission::MentionEveryone => Permissions::MENTION_EVERYONE,
    }
}

fn option(argument: &Argument) -> Value {
    use ArgumentType::{
        Boolean, Channel, Choice, Duration, Integer, Member, Number, Role, Text, User, Word,
    };

    let kind = match argument.r#type {
        Word | Text | Duration | Choice => 3,
        Integer => 4,
        Boolean => 5,
        User | Member => 6,
        Channel => 7,
        Role => 8,
        Number => 10,
    };

    let mut option = json!({
        "name": argument.name,
        "description": argument.description,
        "type": kind,
        "required": argument.required,
    });

    if argument.r#type == Choice {
        option["choices"] = json!(argument.choices);
    }

    if argument.autocomplete.is_some() {
        option["autocomplete"] = true.into();
    }

    let min = argument.min;
    let max = argument.max;
    match argument.r#type {
        Integer | Number => {
            if let Some(min) = min {
                option["min_value"] = json_number(min);
            }
            if let Some(max) = max {
                option["max_value"] = json_number(max);
            }
        }
        Word | Text => {
            if let Some(min) = min {
                option["min_length"] = json_number(min.floor().max(0.0));
            }
            if let Some(max) = max {
                option["max_length"] = json_number(max.floor().min(6_000.0));
            }
        }
        _ => {}
    }

    option
}

impl GuildSettings {
    /// Gets a table's entries, as far as the server's plan reaches.
    pub fn table(&self, name: &str) -> &[repaint_config::custom_commands::TableEntry] {
        let limit = |limit| usize::try_from(self.limit(limit)).unwrap_or_default();
        let tables = &self.data.commands.tables;
        let mut tables = tables.iter().take(limit(Limit::CustomCommandTables));
        let entries = tables
            .find(|table| table.name == name)
            .map_or(&[][..], |table| &table.entries);
        &entries[..entries.len().min(limit(Limit::CustomCommandTableEntries))]
    }
}

/// Gets what a rendered message says, for places that can only show text.
fn described(message: Option<&Rendered>) -> String {
    let body = match message {
        Some(Rendered::Ready { body, .. }) => Value::Object(body.clone()),
        _ => Value::Null,
    };
    let embed = &body["embeds"][0];
    let found = [&body["content"], &embed["description"], &embed["title"]];
    let mut found = found.into_iter().filter_map(Value::as_str);
    let found = found.find(|text| !text.is_empty());

    found.unwrap_or("The action failed.").to_owned()
}

// Reads what someone gave a command.

/// What's wrong with an argument.
pub struct Problem<'a> {
    pub argument: &'a Argument,
    pub is_missing: bool,
    /// Says what's wrong with it.
    pub message: String,
}

/// The variables of every argument, or the first problem.
pub type Read<'a> = Result<Object, Problem<'a>>;

/// What was given for an argument.
enum Given {
    /// Text, a number, or true or false.
    Plain(Value),
    User(Arc<User>),
    Member(Arc<Member>),
    /// A channel or role.
    Named {
        id: String,
        name: String,
    },
}

type Values<'a> = HashMap<&'a str, Given>;

fn invalid(argument: &Argument, message: impl Into<String>) -> Problem<'_> {
    Problem {
        argument,
        is_missing: false,
        message: message.into(),
    }
}

pub async fn from_interaction<'a>(
    app: &App,
    arguments: &'a [Argument],
    interaction: &Interaction,
) -> Result<Read<'a>, Failure> {
    let mut values = Values::new();
    for argument in arguments {
        let name = argument.name.as_str();
        let given = match argument.r#type {
            ArgumentType::User => interaction.picked_user(name).cloned().map(Given::User),
            ArgumentType::Member => {
                let member = interaction.picked_member(name).cloned();
                // A user who isn't in the server is wrong, not missing.
                if member.is_none() && interaction.picked_user(name).is_some() {
                    return Ok(Err(invalid(argument, "That user isn't in this server.")));
                }
                member.map(Given::Member)
            }
            ArgumentType::Channel | ArgumentType::Role => {
                let id = interaction.text(name);
                match id {
                    Some(id) => find_named(app, interaction.guild_id, argument.r#type, id).await?,
                    None => None,
                }
            }
            _ => interaction.option(name).cloned().map(Given::Plain),
        };

        values.extend(given.map(|given| (name, given)));
    }

    Ok(finish(app, interaction.guild_id, arguments, values))
}

pub async fn from_message<'a>(
    app: &App,
    guild_id: GuildId,
    arguments: &'a [Argument],
    mut typed: Arguments,
) -> Result<Read<'a>, Failure> {
    let mut values = Values::new();
    for argument in arguments.iter().filter(|argument| argument.flag) {
        let keys = keys(argument);
        if argument.r#type == ArgumentType::Boolean && typed.has(&keys) {
            values.insert(&argument.name, Given::Plain(true.into()));
            continue;
        }
        let Some(value) = typed.value(&keys) else {
            continue;
        };
        let Some(found) = find(app, guild_id, argument, value).await? else {
            return Ok(Err(invalid(argument, expectation(argument))));
        };

        values.insert(&argument.name, found);
    }

    for argument in arguments.iter().filter(|argument| !argument.flag) {
        if argument.r#type == ArgumentType::Text {
            let rest = typed.rest().map(|rest| Given::Plain(rest.into()));
            values.extend(rest.map(|rest| (argument.name.as_str(), rest)));
            continue;
        }

        let word = typed.parsed(|word| fits(argument, word).then(|| word.to_owned()));
        let Some(word) = word else {
            // One that can be left out is skipped: the word may be for the next.
            if argument.required && !typed.is_finished() {
                return Ok(Err(invalid(argument, expectation(argument))));
            }
            continue;
        };
        let Some(found) = find(app, guild_id, argument, &word).await? else {
            return Ok(Err(invalid(argument, not_found(argument))));
        };

        values.insert(&argument.name, found);
    }

    Ok(finish(app, guild_id, arguments, values))
}

fn finish<'a>(
    app: &App,
    guild_id: GuildId,
    arguments: &'a [Argument],
    mut values: Values<'_>,
) -> Read<'a> {
    let mut variables = Object::new();
    for argument in arguments {
        let default = || argument.default.clone().map(Given::Plain);
        let value = values.remove(argument.name.as_str()).or_else(default);
        let value = value.filter(|value| match value {
            Given::Plain(value) => !value.is_null() && value != "",
            _ => true,
        });
        let Some(value) = value else {
            if argument.required {
                return Err(Problem {
                    argument,
                    is_missing: true,
                    message: "This argument is required.".to_owned(),
                });
            }

            let nothing = match argument.r#type {
                ArgumentType::Boolean => false.into(),
                _ => Value::Null,
            };
            variables.insert(format!("args.{}", argument.name), nothing);
            continue;
        };
        if let Given::Plain(value) = &value
            && let Some(problem) = check(argument, value)
        {
            return Err(invalid(argument, problem));
        }

        variables.extend(describe(app, guild_id, argument, value));
    }

    Ok(variables)
}

/// Makes an argument's variables.
fn describe(app: &App, guild_id: GuildId, argument: &Argument, given: Given) -> Object {
    let name = format!("args.{}", argument.name);
    let inside = format!("{name}.");
    match given {
        Given::User(user) => {
            let mut variables = with_prefix(user_variables("user", &user), "user_", &inside);
            variables.extend(object!({ name: user.id }));
            variables
        }
        Given::Member(member) => {
            let own = member_variables("member", &app.cache, guild_id, &member);
            let mut variables = with_prefix(own, "member_", &inside);
            variables.extend(object!({ name: member.id() }));
            variables
        }
        Given::Named { id, name: own } => {
            let mention = match argument.r#type {
                ArgumentType::Role => format!("<@&{id}>"),
                _ => format!("<#{id}>"),
            };
            object!({
                name: id,
                format!("{inside}name"): own,
                format!("{inside}mention"): mention,
            })
        }
        Given::Plain(value) => match argument.r#type {
            ArgumentType::Duration => {
                let text = value.as_str().unwrap_or_default();
                let duration = parse_duration(text)
                    .filter(|_| !is_permanent(text))
                    .map_or(Value::Null, json_number);
                object!({ name: text, format!("{inside}ms"): duration })
            }
            ArgumentType::Choice => {
                let mut choices = argument.choices.iter();
                let choice = choices.find(|choice| value == choice.value);
                let shown = choice.map_or_else(|| value.clone(), |choice| json!(choice.name));
                object!({ name: value, format!("{inside}name"): shown })
            }
            _ => object!({ name: value }),
        },
    }
}

/// Finds what's wrong with a value of the right kind.
fn check(argument: &Argument, value: &Value) -> Option<String> {
    let kind = argument.r#type;
    let min = argument.min;
    let max = argument.max;
    if let Some(number) = value.as_f64() {
        if kind == ArgumentType::Integer && number.fract() != 0.0 {
            return Some("Use a whole number.".to_owned());
        }
        if let Some(min) = min.filter(|min| number < *min) {
            return Some(format!("Use a number of at least {}.", format_number(min)));
        }
        if let Some(max) = max.filter(|max| number > *max) {
            return Some(format!("Use a number of at most {}.", format_number(max)));
        }
    }

    let text = value.as_str()?;

    match kind {
        ArgumentType::Word | ArgumentType::Text => {
            let characters = length(text) as f64;
            if let Some(min) = min.filter(|min| characters < *min) {
                return Some(format!("Use at least {} characters.", format_number(min)));
            }
            let max = max.filter(|max| characters > *max)?;
            Some(format!("Use at most {} characters.", format_number(max)))
        }
        ArgumentType::Duration if !is_duration(text) => {
            Some("Use a duration such as 10m, 2h, or 7d.".to_owned())
        }
        ArgumentType::Choice if argument.choices.iter().all(|choice| choice.value != text) => {
            Some(expectation(argument))
        }
        _ => None,
    }
}

fn is_duration(text: &str) -> bool {
    is_permanent(text) || parse_duration(text).is_some_and(|duration| duration > 0.0)
}

fn boolean(word: &str) -> Option<bool> {
    match word.to_lowercase().as_str() {
        "true" | "yes" | "on" | "y" => Some(true),
        "false" | "no" | "off" | "n" => Some(false),
        _ => None,
    }
}

fn choice(argument: &Argument, word: &str) -> Option<String> {
    let word = word.to_lowercase();
    let mut choices = argument.choices.iter();
    let choice = choices
        .find(|choice| choice.value.to_lowercase() == word || choice.name.to_lowercase() == word);
    choice.map(|choice| choice.value.clone())
}

fn number(word: &str) -> Option<f64> {
    parse_number(word).filter(|number| number.is_finite())
}

/// Whether a word looks like what an argument takes.
fn fits(argument: &Argument, word: &str) -> bool {
    match argument.r#type {
        ArgumentType::Integer | ArgumentType::Number => number(word).is_some(),
        ArgumentType::Boolean => boolean(word).is_some(),
        ArgumentType::User | ArgumentType::Member => parse_user_id(word).is_some(),
        ArgumentType::Channel => parse_channel_id(word).is_some(),
        ArgumentType::Role => parse_role_id(word).is_some(),
        ArgumentType::Duration => is_duration(word),
        ArgumentType::Choice => choice(argument, word).is_some(),
        ArgumentType::Word | ArgumentType::Text => true,
    }
}

/// Turns a word into an argument's value, or none when it doesn't fit or doesn't exist.
async fn find(
    app: &App,
    guild_id: GuildId,
    argument: &Argument,
    word: &str,
) -> Result<Option<Given>, Failure> {
    let plain = |value: Option<Value>| Ok(value.map(Given::Plain));
    match argument.r#type {
        ArgumentType::Integer | ArgumentType::Number => plain(number(word).map(json_number)),
        ArgumentType::Boolean => plain(boolean(word).map(Value::from)),
        ArgumentType::Choice => plain(choice(argument, word).map(Value::from)),
        ArgumentType::Duration => plain(is_duration(word).then(|| word.into())),
        ArgumentType::Word | ArgumentType::Text => plain(Some(word.into())),
        ArgumentType::User => {
            let Some(id) = parse_user_id(word) else {
                return Ok(None);
            };
            Ok(app.discord.user(id).await?.map(Given::User))
        }
        ArgumentType::Member => {
            let Some(id) = parse_user_id(word) else {
                return Ok(None);
            };
            Ok(app.discord.member(guild_id, id).await?.map(Given::Member))
        }
        ArgumentType::Channel => match parse_channel_id(word) {
            Some(id) => find_named(app, guild_id, argument.r#type, &id.to_string()).await,
            None => Ok(None),
        },
        ArgumentType::Role => match parse_role_id(word) {
            Some(id) => find_named(app, guild_id, argument.r#type, &id.to_string()).await,
            None => Ok(None),
        },
    }
}

/// Finds one of the server's channels or roles.
async fn find_named(
    app: &App,
    guild_id: GuildId,
    kind: ArgumentType,
    id: &str,
) -> Result<Option<Given>, Failure> {
    let name = if kind == ArgumentType::Role {
        let role = id.parse().ok().and_then(|id| app.cache.role(guild_id, id));
        role.map(|role| role.name.to_string())
    } else {
        let Ok(id) = id.parse() else {
            return Ok(None);
        };
        let channel = app.discord.channel(guild_id, id).await?;
        channel.map(|channel| match channel.name.as_deref() {
            Some(name) => name.to_owned(),
            None => id.to_string(),
        })
    };

    Ok(name.map(|name| Given::Named {
        id: id.to_owned(),
        name,
    }))
}

/// Says what an argument takes.
fn expectation(argument: &Argument) -> String {
    let text = match argument.r#type {
        ArgumentType::Word => "Enter a value.",
        ArgumentType::Text => "Enter some text.",
        ArgumentType::Integer => "Enter a whole number.",
        ArgumentType::Number => "Enter a number.",
        ArgumentType::Boolean => "Enter yes or no.",
        ArgumentType::User => "Mention a user or enter their ID.",
        ArgumentType::Member => "Mention a member or enter their ID.",
        ArgumentType::Channel => "Mention a channel or enter its ID.",
        ArgumentType::Role => "Mention a role or enter its ID.",
        ArgumentType::Duration => "Enter a duration such as 10m, 2h, or 7d.",
        ArgumentType::Choice => {
            let choices: Vec<_> = argument
                .choices
                .iter()
                .map(|choice| choice.value.as_str())
                .collect();
            return format!("Choose one of: {}.", choices.join(", "));
        }
    };

    text.to_owned()
}

fn not_found(argument: &Argument) -> String {
    match argument.r#type {
        ArgumentType::Member => "That member isn't in this server.".to_owned(),
        ArgumentType::User => "That user doesn't exist.".to_owned(),
        ArgumentType::Channel => "That channel isn't in this server.".to_owned(),
        ArgumentType::Role => "That role isn't in this server.".to_owned(),
        _ => expectation(argument),
    }
}

// Values that commands keep for a server or its members.

/// The most values a server can keep.
const MAX_STORED: i64 = 5_000;

/// Whose values the server's own are saved as.
const SERVER: &str = "server";

impl Run<'_> {
    fn scope(&self, plan: &Plan, scope: StoredScope) -> Result<String, End> {
        match scope {
            StoredScope::Server => Ok(SERVER.to_owned()),
            StoredScope::Member => {
                let id: UserId = self.id(plan, "user", "member")?;
                Ok(id.to_string())
            }
        }
    }

    async fn recall(&mut self, plan: &Plan, step: &StoredValue) -> Result<(), End> {
        let scope = self.scope(plan, step.scope)?;
        let key = self.text(plan, "key")?;

        let mut connection = self.start.app.database.get().await?;
        let guild_id = self.start.settings.id;
        let value = queries::value(&mut connection, guild_id, &scope, &key).await?;
        drop(connection);

        self.set(
            plan,
            [("found", json!(value.is_some())), ("value", json!(value))],
        );

        Ok(())
    }

    async fn forget(&mut self, plan: &Plan, step: &StoredValue) -> Result<(), End> {
        let scope = self.scope(plan, step.scope)?;
        let key = self.text(plan, "key")?;
        let mut connection = self.start.app.database.get().await?;
        let guild_id = self.start.settings.id;
        queries::forget_value(&mut connection, guild_id, &scope, &key).await?;
        Ok(())
    }

    async fn remember(&mut self, plan: &Plan, step: &Remember) -> Result<(), End> {
        let scope = self.scope(plan, step.scope)?;
        let key = self.text(plan, "key")?;
        let value = self.evaluate(plan, "value")?;
        let guild_id = self.start.settings.id;

        let mut connection = self.start.app.database.get().await?;
        let connection = &mut connection;
        let known = queries::value(connection, guild_id, &scope, &key).await?;
        if known.is_none() && queries::count_values(connection, guild_id).await? >= MAX_STORED {
            return Err(End::errored(format!(
                "This server already stores {MAX_STORED} values. Forget some first."
            )));
        }

        match step.operation {
            StoreOperation::Add => {
                let amount = format_number(value.as_f64().unwrap_or_default());
                queries::add_to_value(connection, guild_id, &scope, &key, &amount).await?;
            }
            StoreOperation::Set => {
                let text = to_text(&value);
                queries::set_value(connection, guild_id, &scope, &key, &text).await?;
            }
        }

        Ok(())
    }

    async fn rank(&mut self, plan: &Plan, step: &Leaderboard) -> Result<(), End> {
        let key = self.text(plan, "key")?;

        let mut connection = self.start.app.database.get().await?;
        let is_highest = step.order == Order::Highest;
        let guild_id = self.start.settings.id;
        let rows = queries::ranked(&mut connection, guild_id, &key, is_highest, step.limit).await?;
        drop(connection);

        let rows = rows.into_iter().enumerate();
        let entries: Vec<Value> = rows
            .map(|(index, row)| {
                json!({
                    "rank": index + 1,
                    "user_id": row.scope_id,
                    "user_mention": format!("<@{}>", row.scope_id),
                    "value": row.value,
                })
            })
            .collect();

        self.set(
            plan,
            [("count", json!(entries.len())), ("entries", json!(entries))],
        );

        Ok(())
    }
}
