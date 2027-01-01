//! How commands, buttons and events reach the code that handles them, and how what it answers is
//! sent.

mod access;
mod interactions;
mod messages;
pub mod registration;

use std::{
    collections::HashMap,
    fmt,
    sync::{
        Arc, Mutex, MutexGuard,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};

use futures_util::future::BoxFuture;
use interactions::send_reply;
use messages::delete_later;
use repaint_config::commands::{Menu, built_in_command};
use repaint_responses::{Kind, Object, Rendered, with_control_rows};
use repaint_service::log;
use serde_json::{Value, json};
use twilight_model::{
    guild::Permissions,
    id::{
        Id,
        marker::{ApplicationMarker, GenericMarker},
    },
};
use uuid::Uuid;

use crate::{
    app::App,
    arguments::Arguments,
    commands, components,
    lib::{
        custom_commands::CustomCommand,
        discord::{DiscordError, File},
        error_log::{Problem, Report},
        settings::{GuildSettings, LoadError, RenderError},
        socket::RequestError,
        utils::{ChannelId, GuildId, MessageId, UserId, lock},
    },
};

pub use access::{ChannelRefusal, CommandAccess};
pub use interactions::{
    Interaction, InteractionKind, delete_reply_later, hide, run_interaction, suggest,
};
pub use messages::{Embed, IncomingMessage, run_message};
pub use registration::{Registration, message_prefix, running_usage, usage};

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

pub type OnComponent = for<'a> fn(
    &'a Arc<App>,
    &'a Arc<Interaction>,
    &'a Arc<GuildSettings>,
) -> BoxFuture<'a, Result<Reply, Failure>>;

/// What happens when someone uses a button, menu or form.
pub struct Component {
    pub id: CustomId,
    pub run: OnComponent,
}

/// Which components it's about, by the ID Repaint gave them.
#[derive(Clone, Copy, Debug)]
pub enum CustomId {
    Is(&'static str),
    /// What follows says what it's for.
    StartsWith(&'static str),
}

impl CustomId {
    fn matches(self, id: &str) -> bool {
        match self {
            Self::Is(name) => id == name,
            Self::StartsWith(start) => id.starts_with(start),
        }
    }
}

/// Runs what a button, menu or form is for, and answers whoever used it. Only they see it.
pub async fn run_component(app: &Arc<App>, interaction: &Arc<Interaction>) -> Result<(), Failure> {
    let settings = app.settings.guild(interaction.guild_id).await?;
    let place = Place {
        guild_id: Some(settings.id),
        ..Place::default()
    };
    let component = components::ALL
        .iter()
        .find(|component| component.id.matches(&interaction.custom_id));

    let result = match component {
        Some(component) => (component.run)(app, interaction, &settings).await,
        None => Err(Failure::Other(format!(
            "Repaint has no component \"{}\"",
            interaction.custom_id
        ))),
    };
    let reply = result.unwrap_or_else(|failure| {
        app.report(
            &failure,
            "An error occurred while executing a component.",
            place,
        )
        .reply("component")
    });

    let error_delay = settings.data.responses.error_delete_after_ms;
    let delete_after = error_delay.filter(|_| reply.kind == Kind::Error);
    send_reply(app, interaction, &settings, reply, true, delete_after).await
}

/// What a command or button answers.
pub struct Reply {
    /// None when it sent its answer itself.
    pub message: Option<Rendered>,
    pub kind: Kind,
    pub files: Vec<File>,
    /// A second message, for what takes longer. It's sent once it's there.
    pub follow_up: Option<BoxFuture<'static, Result<Option<Rendered>, Failure>>>,
}

impl Reply {
    pub fn new(message: Rendered, kind: Kind) -> Self {
        Self {
            message: Some(message),
            kind,
            files: Vec::new(),
            follow_up: None,
        }
    }

    /// Nothing more to say.
    pub fn none() -> Self {
        Self {
            message: None,
            kind: Kind::Normal,
            files: Vec::new(),
            follow_up: None,
        }
    }

    /// Also offers something in a message of its own, unless another one already follows.
    pub fn offering(mut self, offer: Rendered) -> Self {
        let earlier = self.follow_up.take();
        self.follow_up = Some(Box::pin(async move {
            match earlier {
                Some(earlier) => earlier.await.map(|sent| sent.or(Some(offer))),
                None => Ok(Some(offer)),
            }
        }));
        self
    }

    pub fn error(body: Object) -> Self {
        let message = Rendered::Ready {
            body,
            shortened: false,
        };
        Self::new(message, Kind::Error)
    }

    /// Puts Repaint's own buttons and menus below the message, in place of any it had.
    pub fn with_rows(mut self, rows: Vec<Value>) -> Self {
        if let Some(Rendered::Ready { body, .. }) = &mut self.message {
            *body = with_control_rows(std::mem::take(body), rows);
        }
        self
    }
}

// Answers of more than one message.

/// Sends a command's messages, each the way its only answer would be sent.
pub struct Replier {
    app: Arc<App>,
    settings: Arc<GuildSettings>,
    command: String,
    place: Source,
}

enum Source {
    Interaction {
        interaction: Arc<Interaction>,
        /// Whether the deferred reply was used.
        is_answered: AtomicBool,
    },
    /// Under the message with a button, menu or form.
    Component(Arc<Interaction>),
    Message {
        channel_id: ChannelId,
        id: MessageId,
    },
    /// Where a command was used a while ago.
    Channel(ChannelId),
}

impl Replier {
    /// Answers a command that was deferred.
    pub fn to_interaction(
        app: &Arc<App>,
        settings: &Arc<GuildSettings>,
        command: &str,
        interaction: &Arc<Interaction>,
    ) -> Self {
        let place = Source::Interaction {
            interaction: Arc::clone(interaction),
            is_answered: AtomicBool::new(false),
        };
        Self::new(app, settings, command, place)
    }

    /// Answers a button, menu or form, whose message was updated or left as it is.
    pub fn to_component(
        app: &Arc<App>,
        settings: &Arc<GuildSettings>,
        command: &str,
        interaction: &Arc<Interaction>,
    ) -> Self {
        let place = Source::Component(Arc::clone(interaction));
        Self::new(app, settings, command, place)
    }

    pub fn to_message(
        app: &Arc<App>,
        settings: &Arc<GuildSettings>,
        command: &str,
        message: &IncomingMessage,
    ) -> Self {
        let place = Source::Message {
            channel_id: message.channel_id,
            id: message.id,
        };
        Self::new(app, settings, command, place)
    }

    /// Says something in a channel, once nobody waits for an answer anymore.
    pub fn to_channel(
        app: &Arc<App>,
        settings: &Arc<GuildSettings>,
        command: &str,
        channel_id: ChannelId,
    ) -> Self {
        Self::new(app, settings, command, Source::Channel(channel_id))
    }

    fn new(app: &Arc<App>, settings: &Arc<GuildSettings>, command: &str, place: Source) -> Self {
        Self {
            app: Arc::clone(app),
            settings: Arc::clone(settings),
            command: command.to_owned(),
            place,
        }
    }

    /// Sends a message, unless the server turned it off.
    pub async fn send(&self, message: Rendered) -> Result<(), Failure> {
        self.answer(message, None, Kind::Normal).await
    }

    /// Sends a message, unless the server turned it off.
    ///
    /// # Arguments
    ///
    /// * `is_private` - Whether only whoever used the command sees it. None follows the settings.
    pub async fn answer(
        &self,
        message: Rendered,
        is_private: Option<bool>,
        kind: Kind,
    ) -> Result<(), Failure> {
        if let Rendered::Ready { body, .. } = message {
            self.answer_with(body, is_private, kind).await?;
        }
        Ok(())
    }

    /// Sends a message, and gets its ID.
    pub async fn answer_with(
        &self,
        mut body: Object,
        is_private: Option<bool>,
        kind: Kind,
    ) -> Result<MessageId, Failure> {
        let (app, settings) = (&self.app, &self.settings);
        let discord = &app.discord;
        let is_usually_private = settings.is_private(&self.command);
        let is_private = is_private.unwrap_or(is_usually_private);
        let delete_after = settings.delete_reply_after(&self.command, kind);

        let interaction = match &self.place {
            Source::Interaction {
                interaction,
                is_answered,
            } => {
                if !is_answered.swap(true, Ordering::Relaxed) {
                    if is_private == is_usually_private {
                        let sent = discord.edit_reply(interaction, &body, &[]).await?;
                        if let Some(after) = delete_after {
                            delete_reply_later(app, interaction, None, after);
                        }
                        return Ok(sent.id);
                    }
                    // Who sees the deferred reply can't change, so it makes way for another.
                    let _ = discord.delete_reply(interaction).await;
                }
                interaction
            }
            Source::Component(interaction) => interaction,
            Source::Message { channel_id, .. } | Source::Channel(channel_id) => {
                if let Source::Message { id, .. } = &self.place {
                    self.refer(&mut body, *id);
                }
                let sent = discord.create_message(*channel_id, &body, &[]).await?;
                if let Some(after) = delete_after {
                    delete_later(app, sent.channel_id, sent.id, after);
                }
                return Ok(sent.id);
            }
        };
        if is_private {
            hide(&mut body);
        }
        let sent = discord.follow_up(interaction, &body, &[]).await?;
        if let Some(after) = delete_after {
            delete_reply_later(app, interaction, Some(sent.id), after);
        }
        Ok(sent.id)
    }

    /// Makes a message a reply, unless what it replies to is about to be deleted.
    fn refer(&self, body: &mut Object, id: MessageId) {
        if self.settings.delete_input_after(&self.command).is_none() {
            let reference = json!({ "message_id": id, "fail_if_not_exists": false });
            body.insert("message_reference".to_owned(), reference);
        }
    }

    /// Whether it answers a button, menu or form, whose own message it can change.
    pub fn can_edit_source(&self) -> bool {
        matches!(self.place, Source::Component(_))
    }

    /// Changes the message with the button, menu or form.
    pub async fn edit_source(&self, body: &Object) -> Result<MessageId, Failure> {
        let Source::Component(interaction) = &self.place else {
            return Err(Failure::Other("there's no message to change".to_owned()));
        };
        let edited = self.app.discord.edit_reply(interaction, body, &[]);
        Ok(edited.await?.id)
    }

    /// Gets what the messages can still be changed with later, where Discord gave something.
    pub fn token(&self) -> Option<(Id<ApplicationMarker>, &str)> {
        match &self.place {
            Source::Interaction { interaction, .. } | Source::Component(interaction) => {
                Some((interaction.application_id, interaction.token()))
            }
            Source::Message { .. } | Source::Channel(_) => None,
        }
    }

    /// Fills in the deferred reply if nothing was sent, or takes it away without a message.
    /// Discord would say that Repaint is thinking forever.
    pub async fn finish(&self, done: impl FnOnce() -> Option<Rendered>) {
        let Source::Interaction {
            interaction,
            is_answered,
        } = &self.place
        else {
            return;
        };
        if is_answered.swap(true, Ordering::Relaxed) {
            return;
        }
        let discord = &self.app.discord;
        let _ = match done() {
            Some(Rendered::Ready { body, .. }) => {
                discord.edit_reply(interaction, &body, &[]).await.map(drop)
            }
            _ => discord.delete_reply(interaction).await,
        };
    }
}

/// Why something couldn't be done. Never says what a message holds.
#[derive(Debug, thiserror::Error)]
pub enum Failure {
    #[error(transparent)]
    Database(#[from] repaint_database::Error),
    #[error(transparent)]
    Discord(#[from] DiscordError),
    #[error(transparent)]
    Render(#[from] RenderError),
    #[error("{0}")]
    Service(#[from] RequestError),
    #[error(transparent)]
    Settings(#[from] LoadError),
    /// A setting that can't work, which the server's staff can change.
    #[error("{}", .0.title())]
    Setting(Problem),
    #[error("{0}")]
    Other(String),
}

impl From<diesel::result::Error> for Failure {
    fn from(error: diesel::result::Error) -> Self {
        Self::Database(error.into())
    }
}

/// Where something failed.
#[derive(Clone, Copy, Debug, Default)]
pub struct Place<'a> {
    pub guild_id: Option<GuildId>,
    pub channel_id: Option<ChannelId>,
    /// The user, message or role it was about.
    pub target_id: Option<Id<GenericMarker>>,
    pub command: Option<&'a str>,
    pub response_key: Option<&'a str>,
    pub rule_id: Option<&'a str>,
}

impl Place<'_> {
    pub fn server(guild_id: GuildId) -> Self {
        Self {
            guild_id: Some(guild_id),
            ..Self::default()
        }
    }

    /// Something about a member or user of a server.
    pub fn member(guild_id: GuildId, id: UserId) -> Self {
        Self {
            guild_id: Some(guild_id),
            target_id: Some(id.cast()),
            ..Self::default()
        }
    }
}

/// Where to read more about a failure.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Reference {
    /// The entry in the server's error log, which its staff can read.
    ErrorLog(String),
    /// The line in Repaint's own log.
    Own(String),
}

impl fmt::Display for Reference {
    fn fmt(&self, output: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::ErrorLog(id) | Self::Own(id) => output.write_str(id),
        }
    }
}

impl Reference {
    /// Tells whoever used a command or component that it failed.
    fn reply(&self, what: &str) -> Reply {
        let content = match self {
            Self::ErrorLog(id) => format!(
                "Discord could not complete this action. Server staff can check Error Log in the \
                 dashboard for the cause and suggested fix. Reference: `{id}`."
            ),
            Self::Own(id) => format!(
                "An error occurred while executing this {what}. Please include this ID when \
                 reporting the bug: `{id}`."
            ),
        };
        let mut body = Object::new();
        body.insert("content".to_owned(), content.into());
        body.insert("allowed_mentions".to_owned(), json!({ "parse": [] }));
        Reply::error(body)
    }
}

impl App {
    /// Writes down a failure: in the server's error log when its staff can fix it, and in
    /// Repaint's own otherwise.
    ///
    /// # Arguments
    ///
    /// * `operation` - What Repaint was doing, as a sentence.
    pub fn report(&self, failure: &Failure, operation: &str, place: Place<'_>) -> Reference {
        let problem = match failure {
            Failure::Discord(error) => error.problem(),
            Failure::Setting(problem) => Some(*problem),
            _ => None,
        };

        if let (Some(problem), Some(guild_id)) = (problem, place.guild_id) {
            let command: String = place
                .command
                .unwrap_or_default()
                .chars()
                .filter(|character| character.is_ascii_alphanumeric() || "_-".contains(*character))
                .take(64)
                .collect();
            let operation = match command.as_str() {
                "" => operation.to_owned(),
                command => format!("{operation} ({command})"),
            };
            return Reference::ErrorLog(self.errors.record(Report {
                channel_id: place.channel_id,
                target_id: place.target_id,
                response_key: place.response_key,
                rule_id: place.rule_id,
                ..Report::new(guild_id, problem, &operation)
            }));
        }

        let id = Uuid::new_v4().simple().to_string();
        let guild = place.guild_id.map(|id| format!(" in server {id}"));
        let command = place.command.map(|name| format!(" ({name})"));
        log::write_error(
            &id,
            format_args!(
                "{}{}{}: {failure}",
                operation.trim_end_matches('.'),
                guild.unwrap_or_default(),
                command.unwrap_or_default()
            ),
        );
        Reference::Own(id)
    }
}

// Questions that wait for a button, such as whether to really delete something.

/// How long a question can be answered.
const LIFETIME: Duration = Duration::from_secs(60);

/// What was asked in the last minute, by the ID of the command that asked. Those that were
/// answered are none.
pub struct Prompts<Kind>(Mutex<HashMap<u64, Option<Arc<Kind>>>>);

impl<Kind> Default for Prompts<Kind> {
    fn default() -> Self {
        Self(Mutex::default())
    }
}

impl<Kind> Prompts<Kind> {
    pub fn get(&self, id: u64) -> Option<Arc<Kind>> {
        self.lock().get(&id).cloned().flatten()
    }

    /// Takes a question, so nobody else can answer it.
    pub fn take(&self, id: u64) -> Option<Arc<Kind>> {
        self.lock().get_mut(&id)?.take()
    }

    /// Whether a question was answered lately.
    pub fn was_answered(&self, id: u64) -> bool {
        self.lock().get(&id).is_some_and(Option::is_none)
    }

    fn lock(&self) -> MutexGuard<'_, HashMap<u64, Option<Arc<Kind>>>> {
        lock(&self.0)
    }
}

/// The command that asks something.
#[derive(Clone, Copy)]
pub enum Asker<'a> {
    Interaction(&'a Arc<Interaction>),
    Message(&'a IncomingMessage),
}

/// A message with buttons.
enum Sent {
    Reply(Arc<Interaction>),
    Message(ChannelId, MessageId),
}

impl Asker<'_> {
    pub fn id(&self) -> u64 {
        match self {
            Self::Interaction(interaction) => interaction.id.get(),
            Self::Message(message) => message.id.get(),
        }
    }

    async fn send(&self, app: &App, mut body: Object) -> Result<Sent, Failure> {
        Ok(match self {
            Self::Interaction(interaction) => {
                // The command was deferred, so this fills in its reply.
                app.discord.edit_reply(interaction, &body, &[]).await?;
                Sent::Reply(Arc::clone(interaction))
            }
            Self::Message(message) => {
                let reference = json!({ "message_id": message.id, "fail_if_not_exists": false });
                body.insert("message_reference".to_owned(), reference);
                let sent = app.discord.create_message(message.channel_id, &body, &[]);
                let sent = sent.await?;
                Sent::Message(sent.channel_id, sent.id)
            }
        })
    }
}

impl App {
    /// Asks something, and says so when nobody answers in time.
    ///
    /// # Arguments
    ///
    /// * `prompts` - Where questions of its kind are kept.
    /// * `body` - The message, with its buttons.
    /// * `expired` - Makes the message that takes its place when time is up.
    pub async fn ask<Kind: Send + Sync + 'static>(
        self: &Arc<Self>,
        asker: Asker<'_>,
        prompts: fn(&App) -> &Prompts<Kind>,
        pending: Kind,
        body: Object,
        expired: impl FnOnce(&App, &Kind) -> Option<Object> + Send + 'static,
    ) -> Result<(), Failure> {
        let id = asker.id();
        // Remembered before it's sent, so an answer that comes at once finds it.
        prompts(self).lock().insert(id, Some(Arc::new(pending)));
        let sent = match asker.send(self, body).await {
            Ok(sent) => sent,
            Err(failure) => {
                prompts(self).lock().remove(&id);
                return Err(failure);
            }
        };
        let app = Arc::clone(self);
        tokio::spawn(async move {
            tokio::time::sleep(LIFETIME).await;
            let Some(pending) = prompts(&app).lock().remove(&id).flatten() else {
                return;
            };
            let Some(body) = expired(&app, &pending) else {
                return;
            };
            let body = with_control_rows(body, Vec::new());
            // It may have been deleted, which leaves nothing to change.
            let _ = match sent {
                Sent::Reply(interaction) => app.discord.edit_reply(&interaction, &body, &[]).await,
                Sent::Message(channel_id, id) => {
                    app.discord.edit_message(channel_id, id, &body).await
                }
            };
        });
        Ok(())
    }
}

/// Makes the buttons that confirm something or don't.
///
/// # Arguments
///
/// * `label` - What the button that confirms says.
pub fn confirm_row(label: &str, confirm_id: &str, cancel_id: &str) -> Value {
    json!({
        "type": 1,
        "components": [
            { "type": 2, "style": 4, "label": label, "custom_id": confirm_id },
            { "type": 2, "style": 2, "label": "Cancel", "custom_id": cancel_id },
        ],
    })
}

// The buttons that turn a list's pages.

/// Makes the buttons, or none when there's only one page.
///
/// # Arguments
///
/// * `prefix` - How their IDs start, such as `il:`.
/// * `state` - All it takes to make the list again.
/// * `page` - The page that's shown, from 1.
pub fn page_rows(prefix: &str, state: &str, page: i64, pages: i64) -> Vec<Value> {
    if pages <= 1 {
        return Vec::new();
    }
    let button = |direction: &str, label: &str, is_off: bool| {
        json!({
            "type": 2,
            "style": 1,
            "label": label,
            "custom_id": format!("{prefix}{direction}:{state}:{page}"),
            "disabled": is_off,
        })
    };
    let (is_first, is_last) = (page == 1, page == pages);
    vec![json!({
        "type": 1,
        "components": [
            button("f", "«", is_first),
            button("p", "←", is_first),
            {
                "type": 2,
                "style": 2,
                "label": format!("{page} / {pages}"),
                "custom_id": format!("{prefix}page"),
                "disabled": true,
            },
            button("n", "→", is_last),
            button("l", "»", is_last),
        ],
    })]
}

/// Gets the page that a button leads to. Lists stop at their last page.
///
/// # Arguments
///
/// * `direction` - The first part of the button's ID after its prefix.
/// * `page` - The last part, which is the page it was on.
pub fn turned_page(direction: &str, page: &str) -> Option<i64> {
    let page: i64 = page.parse().ok().filter(|page| *page >= 1)?;
    match direction {
        "f" => Some(1),
        "p" => Some(page - 1),
        "n" => Some(page.saturating_add(1)),
        "l" => Some(i64::MAX),
        _ => None,
    }
}

mod queries {
    use diesel::{ExpressionMethods, OptionalExtension, QueryDsl, QueryResult};
    use diesel_async::{AsyncPgConnection, RunQueryDsl};
    use jiff::Timestamp;
    use repaint_database::tables::{
        application_command_deployment as everywhere,
        guild_application_command_deployment as guilds,
    };
    use serde_json::Value;

    /// The commands that were registered, and when.
    #[derive(Clone, Debug, diesel::Queryable)]
    pub struct Row {
        pub hash: String,
        pub ids: Value,
        pub deployed_at: Timestamp,
    }

    pub async fn guild_deployment(
        connection: &mut AsyncPgConnection,
        application_id: &str,
        guild_id: &str,
    ) -> QueryResult<Option<Row>> {
        guilds::table
            .filter(guilds::application_id.eq(application_id))
            .filter(guilds::guild_id.eq(guild_id))
            .select((
                guilds::command_hash,
                guilds::command_ids,
                guilds::deployed_at,
            ))
            .first(connection)
            .await
            .optional()
    }

    pub async fn save_guild_deployment(
        connection: &mut AsyncPgConnection,
        application_id: &str,
        guild_id: &str,
        commands: &Value,
        row: &Row,
    ) -> QueryResult<()> {
        let values = (
            guilds::command_hash.eq(&row.hash),
            guilds::commands.eq(commands),
            guilds::command_ids.eq(&row.ids),
            guilds::deployed_at.eq(row.deployed_at),
        );
        diesel::insert_into(guilds::table)
            .values((
                guilds::application_id.eq(application_id),
                guilds::guild_id.eq(guild_id),
                values,
            ))
            .on_conflict((guilds::application_id, guilds::guild_id))
            .do_update()
            .set(values)
            .execute(connection)
            .await
            .map(drop)
    }

    /// Gets the hash of the commands registered everywhere.
    pub async fn global_hash(
        connection: &mut AsyncPgConnection,
        application_id: &str,
    ) -> QueryResult<Option<String>> {
        everywhere::table
            .filter(everywhere::application_id.eq(application_id))
            .select(everywhere::command_hash)
            .first(connection)
            .await
            .optional()
    }

    /// Saves that no commands are registered everywhere.
    pub async fn save_no_globals(
        connection: &mut AsyncPgConnection,
        application_id: &str,
        hash: &str,
    ) -> QueryResult<()> {
        let values = (
            everywhere::command_hash.eq(hash),
            everywhere::commands.eq(Value::Array(Vec::new())),
            everywhere::command_ids.eq(Value::Object(serde_json::Map::new())),
            everywhere::deployed_at.eq(Timestamp::now()),
        );
        diesel::insert_into(everywhere::table)
            .values((
                everywhere::application_id.eq(application_id),
                values.clone(),
            ))
            .on_conflict(everywhere::application_id)
            .do_update()
            .set(values)
            .execute(connection)
            .await
            .map(drop)
    }
}
