//! Commands that servers build themselves, and what happens when someone uses them.

mod arguments;
mod prompt;
mod queries;
mod run;
mod runs;
mod sessions;
mod steps;
#[cfg(test)]
mod tests;
mod values;

use std::{collections::HashMap, sync::Arc};

use repaint_config::{
    custom_commands::{
        Action, Argument, ArgumentType, CooldownScope, CustomCommand as Data, DONE_TEMPLATE,
        Message, MessageKind, Permission, Plan,
    },
    json_number, revision,
    tiers::Limit,
};
use repaint_database::tables::CustomCommandRunStatus as Status;
use repaint_responses::{Compiled, Kind, Object, Rendered};
use repaint_service::error;
use serde_json::{Value, json};
use twilight_model::guild::Permissions;

use crate::{
    app::App,
    cache::{channel::Channel, member::Member},
    handling::{Arguments, Failure, Flag, IncomingMessage, Interaction, Replier, Reply},
    settings::GuildSettings,
    text::cut,
    variables::{member_variables, object},
};
use arguments::{Problem, Read};
pub use prompt::press;
use run::{Entry, Start};
pub use runs::delete_old_runs;
pub use sessions::continue_sessions;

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
        let read = arguments::from_interaction(app, &self.data.arguments, interaction).await?;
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
        let read = arguments::from_message(app, settings.id, &self.data.arguments, typed).await?;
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
                let prefix = settings.data.commands.prefixes.first();
                let prefix = prefix.map_or("/", String::as_str);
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
        runs::claim_cooldown(app, settings.id, self.name(), &subject, &cooldown.duration).await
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
    let (min, max) = (argument.min, argument.max);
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
