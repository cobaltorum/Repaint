use std::sync::Arc;

use futures_util::future::BoxFuture;
use repaint_config::commands::{Menu, built_in_command};
use serde_json::{Value, json};
use twilight_model::guild::Permissions;

use super::{Arguments, Failure, IncomingMessage, Interaction, Reply};
use crate::{app::App, commands, custom_commands::CustomCommand, settings::GuildSettings};

/// Runs a command from Discord's own command menu.
pub type OnInteraction = for<'a> fn(
    &'a Arc<App>,
    &'a Arc<Interaction>,
    &'a Arc<GuildSettings>,
) -> BoxFuture<'a, Result<Reply, Failure>>;

/// Runs a command that was typed as a message.
pub type OnMessage = for<'a> fn(
    &'a Arc<App>,
    &'a IncomingMessage,
    Arguments,
    &'a Arc<GuildSettings>,
) -> BoxFuture<'a, Result<Reply, Failure>>;

/// A command. What it's called in messages, and which menu it's in, is in the settings crate,
/// since the dashboard needs that too.
pub struct Command {
    pub name: &'static str,
    pub description: &'static str,
    pub category: &'static str,
    /// What to type after its name, for the help command.
    pub examples: &'static [&'static str],
    /// What members need to use it, unless the server says otherwise.
    pub permissions: Option<Permissions>,
    /// The options Discord shows, as its API takes them.
    pub options: Option<fn() -> Value>,
    pub flags: &'static [Flag<'static>],
    /// How it's typed, where that isn't clear from its options.
    pub message_usage: Option<&'static str>,
    /// Whether it answers Discord itself, rather than showing that Repaint is thinking.
    pub answers_itself: bool,
    pub on_interaction: OnInteraction,
    pub on_message: Option<OnMessage>,
}

/// An option that's typed as `--name`.
#[derive(Clone, Copy, Debug)]
pub struct Flag<'a> {
    pub keys: &'a [&'a str],
    pub takes_value: bool,
    /// Takes every value that follows, for as long as this accepts them.
    pub accepts: Option<fn(&str) -> bool>,
}

impl<'a> Flag<'a> {
    /// A flag that's there or not.
    pub const fn switch(keys: &'a [&'a str]) -> Self {
        Self {
            keys,
            takes_value: false,
            accepts: None,
        }
    }

    /// A flag with a value after it.
    pub const fn value(keys: &'a [&'a str]) -> Self {
        Self {
            keys,
            takes_value: true,
            accepts: None,
        }
    }
}

impl Command {
    /// What most commands have. Each fills in the rest.
    pub const BASE: Self = Self {
        name: "",
        description: "",
        category: "Utility",
        examples: &[""],
        permissions: None,
        options: None,
        flags: &[],
        message_usage: None,
        answers_itself: false,
        on_interaction: |_, _, _| {
            Box::pin(async { Err(Failure::Other("The command does nothing.".to_owned())) })
        },
        on_message: None,
    };

    /// What it can be called in messages, unless a server changes that.
    pub fn default_aliases(&self) -> &'static [&'static str] {
        built_in_command(self.name).map_or(&[], |command| command.aliases)
    }

    pub fn menu(&self) -> Option<Menu> {
        built_in_command(self.name)?.menu
    }

    /// Describes it the way Discord registers it.
    pub fn registration(&self) -> Value {
        let mut registration = match self.menu() {
            Some(Menu::User) => json!({ "name": self.name, "type": 2 }),
            Some(Menu::Message) => json!({ "name": self.name, "type": 3 }),
            None => json!({ "name": self.name, "type": 1, "description": self.description }),
        };
        if let Some(permissions) = self.permissions {
            registration["default_member_permissions"] = permissions.bits().to_string().into();
        }
        if let Some(options) = self.options {
            registration["options"] = options();
        }
        registration
    }
}

/// One of Repaint's commands, or one the server built.
#[derive(Clone)]
pub enum AnyCommand {
    BuiltIn(&'static Command),
    Custom(Arc<CustomCommand>),
}

impl AnyCommand {
    pub fn name(&self) -> &str {
        match self {
            Self::BuiltIn(command) => command.name,
            Self::Custom(command) => command.name(),
        }
    }

    pub fn description(&self) -> &str {
        match self {
            Self::BuiltIn(command) => command.description,
            Self::Custom(command) => &command.data.description,
        }
    }

    pub fn category(&self) -> &'static str {
        match self {
            Self::BuiltIn(command) => command.category,
            Self::Custom(_) => "Custom Commands",
        }
    }

    /// Whether it also works as a message.
    pub fn can_be_typed(&self) -> bool {
        match self {
            Self::BuiltIn(command) => command.on_message.is_some(),
            Self::Custom(_) => true,
        }
    }

    pub fn menu(&self) -> Option<Menu> {
        match self {
            Self::BuiltIn(command) => command.menu(),
            Self::Custom(_) => None,
        }
    }

    /// The options Discord shows, as its API takes them.
    pub fn options(&self) -> Vec<Value> {
        match self {
            Self::BuiltIn(command) => match command.options.map(|options| options()) {
                Some(Value::Array(options)) => options,
                _ => Vec::new(),
            },
            Self::Custom(command) => command.options(),
        }
    }

    /// Hands over the options that are typed by name.
    pub fn with_flags<Answer>(&self, use_flags: impl FnOnce(&[Flag]) -> Answer) -> Answer {
        match self {
            Self::BuiltIn(command) => use_flags(command.flags),
            Self::Custom(command) => command.with_flags(use_flags),
        }
    }

    /// Describes it the way Discord registers it.
    pub fn registration(&self) -> Value {
        match self {
            Self::BuiltIn(command) => command.registration(),
            Self::Custom(command) => command.registration(),
        }
    }
}

/// Gets a built-in command by its own name.
pub fn find_command(name: &str) -> Option<&'static Command> {
    commands::ALL
        .iter()
        .find(|command| command.name == name)
        .copied()
}

impl GuildSettings {
    /// What a command can be called in this server's messages.
    pub fn aliases<'a>(&'a self, command: &'a AnyCommand) -> Vec<&'a str> {
        let overrides = self.data.commands.overrides.get(command.name());
        match overrides.and_then(|overrides| overrides.aliases.as_ref()) {
            Some(aliases) => aliases.iter().map(String::as_str).collect(),
            None => match command {
                AnyCommand::BuiltIn(command) => command.default_aliases().to_vec(),
                AnyCommand::Custom(command) => {
                    command.data.aliases.iter().map(String::as_str).collect()
                }
            },
        }
    }

    /// Gets one of the commands the server built, unless it's off.
    pub fn custom_command(&self, name: &str) -> Option<&Arc<CustomCommand>> {
        self.custom.iter().find(|command| command.name() == name)
    }

    /// Gets every command there is in this server, on or off.
    pub fn commands(&self) -> impl Iterator<Item = AnyCommand> {
        let built_in = commands::ALL.iter().copied().map(AnyCommand::BuiltIn);
        built_in.chain(self.custom.iter().cloned().map(AnyCommand::Custom))
    }

    /// Gets a command by its own name.
    pub fn command(&self, name: &str) -> Option<AnyCommand> {
        let custom = || self.custom_command(name).cloned().map(AnyCommand::Custom);
        find_command(name).map(AnyCommand::BuiltIn).or_else(custom)
    }

    /// Gets a command by what it's called in this server's messages.
    pub fn find_typed(&self, name: &str) -> Option<AnyCommand> {
        self.command(name).or_else(|| {
            let mut commands = self.commands();
            commands.find(|command| self.aliases(command).contains(&name))
        })
    }

    /// Whether only whoever uses a command sees its replies.
    pub fn is_private(&self, command: &str) -> bool {
        if built_in_command(command).is_some_and(|command| command.menu.is_some()) {
            return true;
        }
        let overrides = self.data.commands.overrides.get(command);
        let own = || self.custom_command(command)?.data.ephemeral;
        overrides
            .and_then(|overrides| overrides.ephemeral)
            .or_else(own)
            .unwrap_or(self.data.commands.ephemeral)
    }

    /// How long until the message that ran a command is deleted, in milliseconds.
    pub fn delete_input_after(&self, command: &str) -> Option<i64> {
        if let Some(custom) = self.custom_command(command) {
            return custom.data.delete_input_after;
        }
        let overrides = self.data.commands.overrides.get(command)?;
        overrides.delete_input_after.flatten()
    }

    /// How long until a command's reply is deleted, in milliseconds.
    pub fn delete_reply_after(&self, command: &str, kind: repaint_responses::Kind) -> Option<i64> {
        if kind == repaint_responses::Kind::Error {
            return self.data.responses.error_delete_after_ms;
        }
        if let Some(custom) = self.custom_command(command) {
            return custom.data.delete_output_after;
        }
        let overrides = self.data.commands.overrides.get(command)?;
        overrides.delete_output_after.flatten()
    }
}
