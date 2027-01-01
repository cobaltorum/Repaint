//! Commands that servers build themselves from steps.

mod plan;

use std::{
    collections::HashSet,
    sync::{Arc, LazyLock},
};

use indexmap::IndexSet;
use repaint_responses::{
    Compiled, Format, Kind, Object, TemplateError, VariableDefinition, VariableGroup, Variables,
    compile, definition, definitions, is_user_response,
};
use repaint_text::{is_permanent, parse_duration};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::{
    actions::{
        Variable, at, deletion_delay, duration_within, list_variable, or_empty, shared_group,
        template, text_list_variable, variable,
    },
    expressions,
    rules::{
        Issues, Kept, PathPart, Rule, any_of, boolean, choices, id, ids, int, list, number,
        settings, strict_object, switch, text, variants,
    },
    tiers::Limit,
};
pub(crate) use plan::check_steps;
pub use plan::{Outcome, Plan, Scopes, TestEntry, TestInput, TestRun};

/// The most steps one command can have, counting nested ones.
pub const MAX_STEPS: usize = 100;

/// How many levels deep steps can be inside each other.
pub const MAX_DEPTH: usize = 8;

const ONE_DAY: i64 = 24 * 60 * 60 * 1_000;

choices! {
    /// A permission that a command can require.
    pub enum Permission {
        Administrator,
        ManageGuild,
        ManageRoles,
        ManageChannels,
        ManageMessages,
        ManageNicknames,
        ManageThreads,
        ModerateMembers,
        KickMembers,
        BanMembers,
        ViewAuditLog,
        MentionEveryone,
    }

    pub enum ArgumentType {
        /// One word, or several in quotes.
        Word = "string",
        /// The rest of the message.
        Text = "text",
        Integer = "integer",
        Number = "number",
        Boolean = "boolean",
        User = "user",
        Member = "member",
        Channel = "channel",
        Role = "role",
        Duration = "duration",
        Choice = "choice",
    }

    /// Who waits when a command was just used.
    pub enum CooldownScope {
        User = "user",
        Channel = "channel",
        Guild = "guild",
    }
}

settings! {
    pub struct CustomCommand {
        pub name: String = text()
            .trim()
            .pattern(r"^[a-z0-9]+(?:-[a-z0-9]+)*$")
            .or("Use lowercase letters, numbers, and separating dashes.")
            .at_most(32),
        pub description: String = text()
            .trim()
            .at_least(1)
            .at_most(100)
            .default("A custom command."),
        pub enabled: bool = switch(true),
        pub aliases: Vec<String> = list(
            text()
                .trim()
                .pattern(r"^[a-z0-9]+(?:-[a-z0-9]+)*$")
                .at_most(32),
        )
        .at_most(10)
        .or_empty(),
        /// What members need, unless the server overrides it.
        pub permissions: Vec<Permission> = list(Permission::rule()).at_most(12).or_empty(),
        /// Whether replies are private. Null follows the server's setting.
        pub ephemeral: Option<bool> = boolean().or_null(),
        pub delete_input_after: Option<i64> = deletion_delay().or_null(),
        pub delete_output_after: Option<i64> = deletion_delay().or_null(),
        pub messages: CommandMessages = CommandMessages::rule().filled(),
        pub cooldown: Option<Cooldown> = Cooldown::rule().or_null(),
        pub arguments: Vec<Argument> = list(Argument::rule()).at_most(25).or_empty(),
        pub steps: Steps = list(Step::rule()).at_most(MAX_STEPS).or_empty(),
    }
    check check_steps;

    /// What Repaint says instead of its own messages about the command.
    pub struct CommandMessages {
        pub cooldown: Option<Message> = Message::rule(),
        pub failed: Option<Message> = Message::rule(),
        /// Sent when a slash command ends without a reply.
        pub done: Option<Message> = Message::rule(),
        pub denied: Option<Message> = Message::rule(),
        pub expired: Option<Message> = Message::rule(),
        pub not_allowed: Option<Message> = Message::rule(),
        pub already_pressed: Option<Message> = Message::rule(),
    }

    pub struct Cooldown {
        pub scope: CooldownScope = CooldownScope::rule().default(CooldownScope::User),
        pub duration: String = text().trim().refine(
            |value| duration_within(value, 1_000, ONE_DAY),
            "Use a duration from 1 second to 1 day.",
        ),
        pub bypass_roles: Vec<String> = ids().at_most(25).or_empty(),
    }

    pub struct Argument {
        pub name: String = argument_name(),
        pub description: String = text().trim().at_least(1).at_most(100),
        pub r#type: ArgumentType = ArgumentType::rule(),
        pub required: bool = switch(false),
        /// Whether it's given by name, such as `--reason`.
        pub flag: bool = switch(false),
        /// One letter that stands for its name.
        pub short: Option<String> = text()
            .pattern("^[a-z]$")
            .or("Use one lowercase letter.")
            .or_null(),
        /// The lowest number, or the shortest text.
        pub min: Option<f64> = number().or_null(),
        pub max: Option<f64> = number().or_null(),
        pub choices: Vec<ArgumentChoice> = list(ArgumentChoice::rule()).at_most(25).or_empty(),
        pub default: Option<Value> = scalar().or_null(),
        /// The table whose keys are suggested.
        pub autocomplete: Option<String> = step_id().or_null(),
        pub messages: ArgumentMessages = ArgumentMessages::rule().filled(),
    }
    check check_argument;

    pub struct ArgumentChoice {
        pub name: String = text().trim().at_least(1).at_most(100),
        pub value: String = text().trim().at_least(1).at_most(100),
    }

    pub struct ArgumentMessages {
        pub missing: Option<Message> = Message::rule(),
        pub invalid: Option<Message> = Message::rule(),
    }
}

pub(crate) fn max_commands() -> usize {
    Limit::CustomCommands.ceiling() as usize
}

fn argument_name() -> Rule {
    text()
        .trim()
        .pattern("^[a-z0-9_]{1,32}$")
        .or("Use 1–32 lowercase letters, numbers, and underscores.")
}

/// The name of a step, a variable or a table.
pub(crate) fn step_id() -> Rule {
    text()
        .trim()
        .pattern("^[a-z][a-z0-9_]{0,31}$")
        .or("Start with a letter, then use up to 31 lowercase letters, numbers, and underscores.")
}

/// Text, a number, or true or false.
fn scalar() -> Rule {
    any_of(vec![text(), number(), boolean()])
}

fn check_argument(argument: &Argument, issues: &mut Issues) {
    use ArgumentType::{Choice, Integer, Number, Text, Word};

    let kind = argument.r#type;
    if argument.autocomplete.is_some() && !matches!(kind, Word | Text) {
        issues.add(
            at!["autocomplete"],
            "Only text arguments can suggest values.",
        );
    }

    if kind == Choice && argument.choices.is_empty() {
        issues.add(at!["choices"], "Add at least one choice.");
    }

    if kind != Choice && !argument.choices.is_empty() {
        issues.add(at!["choices"], "Only choice arguments have choices.");
    }

    if argument.short.is_some() && !argument.flag {
        issues.add(at!["short"], "Only named arguments have a short name.");
    }

    if kind == Text && argument.flag {
        issues.add(at!["flag"], "A rest-of-message argument can't be named.");
    }

    let has_range = matches!(kind, Integer | Number | Word | Text);
    if !has_range && (argument.min.is_some() || argument.max.is_some()) {
        issues.add(at!["min"], "Only numbers and text have limits.");
    }

    if let (Some(min), Some(max)) = (argument.min, argument.max)
        && min > max
    {
        issues.add(at!["max"], "The minimum can't be above the maximum.");
    }

    let Some(default) = &argument.default else {
        return;
    };

    if argument.required {
        issues.add(at!["default"], "Required arguments can't have a default.");
    } else if !is_valid_default(argument, default) {
        issues.add(
            at!["default"],
            "This default doesn't match the argument's type.",
        );
    }
}

fn is_valid_default(argument: &Argument, default: &Value) -> bool {
    match argument.r#type {
        ArgumentType::Boolean => default.is_boolean(),
        ArgumentType::Integer => default.as_f64().is_some_and(|value| value.fract() == 0.0),
        ArgumentType::Number => default.is_number(),
        ArgumentType::Choice => argument
            .choices
            .iter()
            .any(|choice| *default == choice.value),
        ArgumentType::Duration => default.as_str().is_some_and(|text| {
            is_permanent(text) || parse_duration(text).is_some_and(|duration| duration > 0.0)
        }),
        ArgumentType::Word | ArgumentType::Text => default.is_string(),
        _ => false,
    }
}

// The steps a command is built from.

/// The most items a step can go through or read.
pub const MAX_ITEMS: i64 = 25;

/// The longest a Schedule step can wait, in milliseconds.
pub const MAX_SCHEDULE_DELAY: i64 = 30 * 24 * 60 * 60 * 1_000;

/// Steps that run one after another. A command's plan shares them.
pub type Steps = Vec<Arc<Step>>;

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Step {
    /// What later steps find its results under.
    pub id: Option<String>,
    #[serde(flatten)]
    pub action: Action,
}

impl Step {
    fn rule() -> Rule {
        static RULE: Kept = Kept::new(|| Action::rule_with(|| vec![("id", step_id().or_null())]));
        Rule::shared(concat!(module_path!(), "::Step"), || &RULE)
    }

    /// The lists of steps inside this one, and where in it each is.
    pub fn branches(&self) -> Vec<(Vec<PathPart>, &Steps)> {
        match &self.action {
            Action::If(step) => vec![
                (at!["then"].into(), &step.then),
                (at!["else"].into(), &step.r#else),
            ],
            Action::Switch(step) => {
                let cases = step.cases.iter().enumerate();
                cases
                    .map(|(index, case)| (at!["cases", index, "steps"].into(), &case.steps))
                    .chain([(at!["default"].into(), &step.default)])
                    .collect()
            }
            Action::Prompt(step) => {
                let choices = step.choices.iter().enumerate();
                choices
                    .map(|(index, choice)| (at!["choices", index, "steps"].into(), &choice.steps))
                    .chain([(at!["expired"].into(), &step.expired)])
                    .collect()
            }
            Action::Schedule(Schedule { steps, .. })
            | Action::Repeat(Repeat { steps, .. })
            | Action::ForEach(ForEach { steps, .. }) => vec![(at!["steps"].into(), steps)],
            _ => Vec::new(),
        }
    }
}

variants! {
    pub enum Action {
        Reply(Reply),
        SendMessage(SendMessage),
        Fail(Fail),
        Stop(Stop),
        SetVariable(SetVariable),
        If(If),
        Switch(Switch),
        GetMember(GetMember),
        GetInfractions(GetInfractions),
        Punish(Punish),
        AddRoles(ChangeMemberRoles),
        RemoveRoles(ChangeMemberRoles),
        DirectMessage(SendDirectMessage),
        ManageMessage(ManageMessage),
        UpdateInfraction(UpdateInfraction),
        DeleteInfraction(DeleteInfraction),
        SetNickname(SetNickname),
        Timeout(Timeout),
        Wait(Wait),
        Prompt(Prompt),
        EditMessage(EditMessage),
        Lookup(Lookup),
        Remember(Remember),
        Recall(StoredValue),
        Forget(StoredValue),
        Schedule(Schedule),
        Repeat(Repeat),
        Leaderboard(Leaderboard),
        ForEach(ForEach),
    }
}

choices! {
    pub enum Punishment {
        Warn,
        Mute,
        Kick,
        Ban,
        Unmute,
        Unban,
    }

    /// What happens to the command when a step doesn't work.
    pub enum OnError {
        Fail = "fail",
        Continue = "continue",
    }

    pub enum MessageChange {
        Delete,
        Pin,
        Unpin,
    }

    pub enum PromptInput {
        Buttons = "buttons",
        Menu = "menu",
    }

    /// Who can answer a prompt.
    pub enum Allowed {
        Executor = "executor",
        MembersWithAccess = "members_with_access",
        Member = "member",
    }

    /// Whose name the steps after a press run in.
    pub enum ActAs {
        Presser = "presser",
        Executor = "executor",
    }

    pub enum Presses {
        Once = "once",
        Many = "many",
    }

    pub enum ButtonStyle {
        Primary,
        Secondary,
        Success,
        Danger,
    }

    pub enum FieldStyle {
        Short = "short",
        Paragraph = "paragraph",
    }

    /// Whether a stored value belongs to the server or to one member.
    pub enum StoredScope {
        Server = "server",
        Member = "member",
    }

    pub enum StoreOperation {
        Set = "set",
        Add = "add",
    }

    pub enum Order {
        Highest = "highest",
        Lowest = "lowest",
    }
}

settings! {
    pub struct Reply {
        pub template: Object = message(),
        pub ephemeral: Option<bool> = boolean().or_null(),
    }

    pub struct SendMessage {
        pub channel: String = expression(),
        pub template: Object = message(),
    }

    /// Replies with an error and ends the command.
    pub struct Fail {
        pub template: Object =
            template().default(json!({ "content": "This command can't run like that." })),
    }

    pub struct Stop {}

    pub struct SetVariable {
        pub name: String = step_id(),
        pub value: String = expression(),
    }

    pub struct If {
        pub condition: String = expression(),
        pub then: Steps = steps(),
        pub r#else: Steps = steps(),
    }

    pub struct Switch {
        pub value: String = expression(),
        pub cases: Vec<Case> = list(Case::rule())
            .at_least(1)
            .or("Add at least one case.")
            .at_most(25),
        pub default: Steps = steps(),
    }

    pub struct Case {
        pub values: Vec<Value> = list(scalar())
            .at_least(1)
            .or("Add at least one value.")
            .at_most(25),
        pub steps: Steps = steps(),
    }

    pub struct GetMember {
        pub user: String = expression(),
    }

    pub struct GetInfractions {
        pub user: String = expression(),
        pub limit: i64 = item_limit(),
        /// The only kinds to read. An empty list reads every kind.
        pub actions: Vec<Punishment> = list(Punishment::rule()).at_most(6).or_empty(),
        pub include_inactive: bool = switch(true),
    }

    pub struct Punish {
        pub action: Punishment = Punishment::rule(),
        pub user: String = expression(),
        pub reason: String = words(),
        pub duration: String = words(),
        /// Whether to reply as the built-in command does.
        pub respond: bool = switch(false),
        pub on_error: OnError = on_error(),
    }

    pub struct ChangeMemberRoles {
        pub user: String = expression(),
        pub roles: Vec<String> = list(id())
            .at_least(1)
            .or("Choose at least one role.")
            .at_most(25),
        pub on_error: OnError = on_error(),
    }

    pub struct SendDirectMessage {
        pub user: String = expression(),
        pub template: Object = message(),
        pub on_error: OnError = on_error(),
    }

    pub struct ManageMessage {
        pub action: MessageChange = MessageChange::rule(),
        pub channel: String = expression().default("channel_id"),
        pub message: String = expression(),
        pub on_error: OnError = on_error(),
    }

    /// Changes an infraction. Empty text leaves that part as it is.
    pub struct UpdateInfraction {
        pub infraction: String = expression(),
        pub reason: String = words(),
        pub duration: String = words(),
        pub on_error: OnError = on_error(),
    }

    pub struct DeleteInfraction {
        pub infraction: String = expression(),
        /// Whether to take the punishment back too.
        pub undo: bool = switch(true),
        pub on_error: OnError = on_error(),
    }

    pub struct SetNickname {
        pub user: String = expression(),
        /// Empty takes the nickname away.
        pub nickname: String = words(),
        pub on_error: OnError = on_error(),
    }

    pub struct Timeout {
        pub user: String = expression(),
        /// Empty ends the timeout.
        pub duration: String = words(),
        pub on_error: OnError = on_error(),
    }

    pub struct Wait {
        pub delay_ms: i64 = int().between(100, 10_000).default(1_000),
    }

    /// Shows buttons or a menu, and runs the steps of what's chosen.
    pub struct Prompt {
        pub template: Object = message(),
        pub choices: Vec<PromptChoice> = list(PromptChoice::rule())
            .at_least(1)
            .or("Add at least one button.")
            .at_most(25),
        pub input: PromptInput = PromptInput::rule().default(PromptInput::Buttons),
        pub placeholder: String = text().trim().at_most(150).default(""),
        pub min_choices: i64 = int().between(1, 25).default(1),
        pub max_choices: i64 = int().between(1, 25).default(1),
        pub allowed: Allowed = Allowed::rule().default(Allowed::Executor),
        /// Who can answer when only one member can.
        pub allowed_user: String = expression().default("executor_id"),
        pub act_as: ActAs = ActAs::rule().default(ActAs::Presser),
        pub expires_after_ms: i64 = int().between(60_000, 86_400_000).default(600_000),
        pub ephemeral: Option<bool> = boolean().or_null(),
        pub presses: Presses = Presses::rule().default(Presses::Once),
        /// How many buttons share a row.
        pub columns: i64 = int().between(1, 5).default(5),
        /// Whether it replaces its own message from a loop's last turn.
        pub in_place: bool = switch(false),
        pub once_per_member: bool = switch(true),
        pub expired: Steps = steps(),
    }

    pub struct PromptChoice {
        pub value: String = argument_name(),
        pub label: String = text().trim().at_least(1).at_most(80),
        pub style: ButtonStyle = ButtonStyle::rule().default(ButtonStyle::Secondary),
        pub description: String = text().trim().at_most(100).default(""),
        /// An expression that greys the button out.
        pub disabled: String = text().trim().at_most(1_000).default(""),
        pub form: Option<Form> = Form::rule().or_null(),
        pub steps: Steps = steps(),
    }

    /// Questions a button asks first.
    pub struct Form {
        pub title: String = text().trim().at_least(1).at_most(45),
        pub fields: Vec<FormField> = list(FormField::rule())
            .at_least(1)
            .or("Add at least one field.")
            .at_most(5),
    }

    pub struct FormField {
        pub name: String = argument_name(),
        pub label: String = text().trim().at_least(1).at_most(45),
        pub style: FieldStyle = FieldStyle::rule().default(FieldStyle::Short),
        pub required: bool = switch(true),
        pub placeholder: String = text().at_most(100).default(""),
        pub min_length: Option<i64> = int().between(0, 4_000).or_null(),
        pub max_length: Option<i64> = int().between(1, 4_000).or_null(),
    }

    pub struct EditMessage {
        pub channel: String = expression().default("channel_id"),
        pub message: String = expression(),
        pub template: Object = message(),
        pub on_error: OnError = on_error(),
    }

    pub struct Lookup {
        pub table: String = step_id(),
        pub key: String = words(),
        /// Whether to take any entry instead of the key's.
        pub random: bool = switch(false),
    }

    pub struct Remember {
        pub scope: StoredScope = stored_scope(),
        pub user: String = expression().default("executor_id"),
        pub key: String = stored_key(),
        pub value: String = expression(),
        pub operation: StoreOperation = StoreOperation::rule().default(StoreOperation::Set),
    }

    pub struct StoredValue {
        pub scope: StoredScope = stored_scope(),
        pub user: String = expression().default("executor_id"),
        pub key: String = stored_key(),
    }

    /// Runs steps later, even if Repaint restarts, while the command goes on.
    pub struct Schedule {
        pub delay: String = text().trim().refine(
            |value| duration_within(value, 60_000, MAX_SCHEDULE_DELAY),
            "Use a delay from 1 minute to 30 days.",
        ),
        pub steps: Steps = steps(),
    }

    /// Runs steps again and again while a condition holds.
    pub struct Repeat {
        pub condition: String = expression(),
        pub limit: i64 = int().between(1, 50).default(10),
        pub steps: Steps = steps(),
    }

    /// Ranks members by a value stored for each of them.
    pub struct Leaderboard {
        pub key: String = stored_key(),
        pub order: Order = Order::rule().default(Order::Highest),
        pub limit: i64 = item_limit(),
    }

    pub struct ForEach {
        /// The variable that holds the list.
        pub list: String = text().trim().at_least(1).or("Choose a list."),
        /// What the steps call the current item.
        pub r#as: String = step_id(),
        pub limit: i64 = item_limit(),
        pub steps: Steps = steps(),
    }
}

impl Schedule {
    /// How long it waits, in milliseconds.
    pub fn delay_ms(&self) -> i64 {
        parse_duration(&self.delay).unwrap_or_default() as i64
    }
}

fn steps() -> Rule {
    list(Step::rule()).or_empty()
}

pub(crate) fn expression() -> Rule {
    text()
        .trim()
        .at_least(1)
        .or("Enter an expression.")
        .at_most(expressions::MAX_LENGTH)
}

fn message() -> Rule {
    template().default(json!({ "content": "Done." }))
}

/// Text that can have variables in it.
fn words() -> Rule {
    text().at_most(2_000).default("")
}

fn stored_key() -> Rule {
    text()
        .at_most(2_000)
        .at_least(1)
        .or("Enter a key.")
        .at_most(100)
}

fn stored_scope() -> Rule {
    StoredScope::rule().default(StoredScope::Member)
}

fn on_error() -> Rule {
    OnError::rule().default(OnError::Fail)
}

fn item_limit() -> Rule {
    int().between(1, MAX_ITEMS).default(10)
}

// The messages Repaint sends about a command, and what a server puts in their place.

/// What a slash command that ends without a reply says.
pub static DONE_TEMPLATE: LazyLock<Value> =
    LazyLock::new(|| json!({ "content": "Done.", "allowed_mentions": { "parse": [] } }));

/// What a command says instead of one of Repaint's messages.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum Message {
    /// Another of the server's messages, by its key.
    Response {
        response: String,
    },
    Template {
        template: Object,
    },
}

impl Message {
    fn rule() -> Rule {
        any_of(vec![
            strict_object(vec![("response", text().trim().at_least(1).at_most(100))]),
            strict_object(vec![("template", template())]),
        ])
        .or_null()
    }
}

choices! {
    pub enum MessageKind {
        Missing = "missing",
        Invalid = "invalid",
        Cooldown = "cooldown",
        Failed = "failed",
        Done = "done",
        Denied = "denied",
        Expired = "expired",
        NotAllowed = "not_allowed",
        AlreadyPressed = "already_pressed",
    }
}

impl MessageKind {
    /// The server's message that's sent when the command has none of its own. A finished command
    /// just says "Done.".
    pub fn default_response(self) -> Option<&'static str> {
        Some(match self {
            Self::Missing => "command.missing_argument",
            Self::Invalid => "command.invalid_argument",
            Self::Cooldown => "command.cooldown",
            Self::Failed => "command.failed",
            Self::Denied => "command.permission_denied",
            Self::Expired => "command.prompt_expired",
            Self::NotAllowed => "command.prompt_not_allowed",
            Self::AlreadyPressed => "command.prompt_already_pressed",
            Self::Done => return None,
        })
    }

    pub fn variables(self) -> &'static Variables {
        static DONE: LazyLock<Variables> = LazyLock::new(|| {
            let name = variable("command_name", "The name of the command.", "review");
            Variables::new(vec![
                shared_group("common").clone(),
                shared_group("executor_member").clone(),
                Arc::new(VariableGroup::from_iter([name])),
            ])
        });
        match self.default_response().and_then(definition) {
            Some(definition) => &definition.variables,
            None => &DONE,
        }
    }

    /// Whether one of the server's messages can be sent instead, which needs it to use nothing
    /// that this message doesn't know.
    pub fn allows(self, response: &str) -> bool {
        !is_user_response(response)
            && definition(response).is_some_and(|definition| {
                let mut names = definition.variables.names();
                names.all(|name| self.variables().get(name).is_some())
            })
    }

    /// The keys and names of the server's messages that can be sent instead.
    pub fn responses(self) -> impl Iterator<Item = (&'static str, &'static str)> {
        definitions()
            .iter()
            .filter(move |(key, _)| self.allows(key))
            .map(|(key, definition)| (key.as_str(), definition.label.as_str()))
    }

    pub fn compile(self, template: &Object) -> Result<Compiled, TemplateError> {
        let kind = if self == Self::Done {
            Kind::Normal
        } else {
            Kind::Error
        };
        compile(template, self.variables(), kind, Format::Message, true)
    }
}

// Tables of keys and values that commands look up, such as answers to common questions.

settings! {
    pub struct Table {
        /// What steps look it up by.
        pub name: String = step_id(),
        pub description: String = text().trim().at_most(100).default(""),
        pub entries: Vec<TableEntry> = list(TableEntry::rule())
            .at_most(Limit::CustomCommandTableEntries.ceiling() as usize)
            .or_empty(),
    }
    check check_keys;

    pub struct TableEntry {
        pub key: String = text().trim().at_least(1).or("Enter a key.").at_most(100),
        pub value: String = text().at_least(1).or("Enter a value.").at_most(4_000),
    }
}

impl Table {
    /// Finds an entry. Capital letters in its key don't matter.
    pub fn find(&self, key: &str) -> Option<&TableEntry> {
        let key = key.to_lowercase();
        self.entries
            .iter()
            .find(|entry| entry.key.to_lowercase() == key)
    }
}

fn check_keys(table: &Table, issues: &mut Issues) {
    let mut keys = HashSet::new();
    for (index, entry) in table.entries.iter().enumerate() {
        if !keys.insert(entry.key.to_lowercase()) {
            issues.add(
                at!["entries", index, "key"],
                format!("\"{}\" is already a key.", entry.key),
            );
        }
    }
}

/// Checks that tables have different names and that commands only use tables that exist.
pub(crate) fn check_tables(commands: &[CustomCommand], tables: &[Table], issues: &mut Issues) {
    let mut names = HashSet::new();
    for (index, table) in tables.iter().enumerate() {
        if !names.insert(table.name.as_str()) {
            issues.add(
                at!["tables", index, "name"],
                format!("Another table is already named \"{}\".", table.name),
            );
        }
    }

    let missing = |table: &str| format!("There is no table named \"{table}\".");

    for (index, command) in commands.iter().enumerate() {
        check_lookups(
            &command.steps,
            &at!["custom", index, "steps"],
            &mut |table, path| {
                if !names.contains(table) {
                    issues.add(path, missing(table));
                }
            },
        );
        for (position, argument) in command.arguments.iter().enumerate() {
            if let Some(table) = &argument.autocomplete
                && !names.contains(table.as_str())
            {
                issues.add(
                    at!["custom", index, "arguments", position, "autocomplete"],
                    missing(table),
                );
            }
        }
    }
}

/// Reports every table that steps look something up in.
fn check_lookups(steps: &Steps, path: &[PathPart], report: &mut dyn FnMut(&str, Vec<PathPart>)) {
    for (index, step) in steps.iter().enumerate() {
        let path = [path, &at![index]].concat();
        if let Action::Lookup(lookup) = &step.action {
            report(&lookup.table, [&path[..], &at!["table"]].concat());
        }
        for (branch, steps) in step.branches() {
            check_lookups(steps, &[&path[..], &branch].concat(), report);
        }
    }
}

// The variables a command's expressions and messages can use.

/// What every command knows before its arguments.
pub fn base_variables() -> &'static Arc<VariableGroup> {
    static BASE: LazyLock<Arc<VariableGroup>> = LazyLock::new(|| {
        let mut variables = VariableGroup::clone(shared_group("common"));
        let executor = shared_group("executor_member").iter();
        variables.extend(executor.map(|(name, definition)| (name.clone(), definition.clone())));
        variables.extend([
            variable("command_name", "The name of the command.", "review"),
            variable(
                "channel_id",
                "The ID of the channel the command ran in.",
                "234567890123456789",
            ),
            variable(
                "channel_name",
                "The name of the channel the command ran in.",
                "general",
            ),
            variable(
                "channel_mention",
                "A mention of the channel the command ran in.",
                "<#234567890123456789>",
            ),
        ]);

        Arc::new(variables)
    });
    &BASE
}

/// An infraction's details, named without `infraction_`.
static INFRACTION: LazyLock<VariableGroup> = LazyLock::new(|| {
    let details = shared_group("infraction").iter();
    details
        .map(|(name, definition)| {
            let name = name.strip_prefix("infraction_").unwrap_or(name);
            (name.to_owned(), definition.clone())
        })
        .collect()
});

fn nullable((name, definition): Variable) -> Variable {
    (name, or_empty(&definition))
}

/// Copies a group with something in front of every name.
fn prefixed(prefix: &str, group: &VariableGroup, is_nullable: bool) -> Vec<Variable> {
    let copy = |(name, definition): (&String, &Arc<VariableDefinition>)| {
        let definition = if is_nullable {
            or_empty(definition)
        } else {
            definition.clone()
        };
        (format!("{prefix}{name}"), definition)
    };

    group.iter().map(copy).collect()
}

/// The fields of a list's items, under the name a For Each step gives the item.
fn item_variables(name: &str, items: &VariableGroup) -> Vec<Variable> {
    prefixed(&format!("{name}."), items, false)
}

/// What an argument provides, such as `args.user` and `args.user.mention`.
pub fn argument_variables(argument: &Argument) -> VariableGroup {
    let name = format!("args.{}", argument.name);
    let kind = argument.r#type;
    let is_nullable =
        !argument.required && argument.default.is_none() && kind != ArgumentType::Boolean;

    let main = |example: Value| variable(&name, &argument.description, example);
    let detail = |detail: &str, description: &str, example: Value| {
        variable(format!("{name}.{detail}"), description, example)
    };
    let person = |group: &str| {
        let mut variables = vec![main(json!("123456789012345678"))];
        variables.extend(prefixed(&format!("{name}."), shared_group(group), false));
        variables
    };

    let variables = match kind {
        ArgumentType::Word | ArgumentType::Text => vec![main(json!("example"))],
        ArgumentType::Integer | ArgumentType::Number => vec![main(json!(3))],
        ArgumentType::Boolean => vec![main(json!(true))],
        ArgumentType::Choice => {
            let first = argument.choices.first();
            let value = first.map_or("", |choice| &choice.value);
            let label = first.map_or("", |choice| &choice.name);
            vec![
                main(json!(value)),
                detail("name", "The name of the chosen option.", json!(label)),
            ]
        }
        ArgumentType::Duration => vec![
            main(json!("1h")),
            nullable(detail(
                "ms",
                "The duration in milliseconds, or empty when permanent.",
                json!(3_600_000),
            )),
        ],
        ArgumentType::User => person("user"),
        ArgumentType::Member => person("member"),
        ArgumentType::Channel => vec![
            main(json!("234567890123456789")),
            detail("name", "The channel's name.", json!("general")),
            detail(
                "mention",
                "A mention of the channel.",
                json!("<#234567890123456789>"),
            ),
        ],
        ArgumentType::Role => vec![
            main(json!("234567890123456789")),
            detail("name", "The role's name.", json!("general")),
            detail(
                "mention",
                "A mention of the role.",
                json!("<@&234567890123456789>"),
            ),
        ],
    };

    variables
        .into_iter()
        .map(|variable| {
            if is_nullable {
                nullable(variable)
            } else {
                variable
            }
        })
        .collect()
}

/// What a step with an ID leaves for later ones, under `steps.<id>.`.
pub fn step_variables(id: &str, action: &Action) -> VariableGroup {
    let prefix = format!("steps.{id}.");
    let output = |name: &str, description: &str, example: Value| {
        variable(format!("{prefix}{name}"), description, example)
    };
    let result = |what: &str| {
        vec![
            output("ok", &format!("Whether {what} succeeded."), json!(true)),
            nullable(output(
                "error",
                "Why it failed, or empty when it succeeded.",
                json!("That member is above you."),
            )),
        ]
    };

    let infraction = || prefixed(&format!("{prefix}infraction."), &INFRACTION, true);

    let variables = match action {
        Action::Reply(_) | Action::SendMessage(_) => vec![output(
            "message.id",
            "The ID of the sent message.",
            json!("345678901234567890"),
        )],
        Action::GetMember(_) => {
            let mut variables = vec![output(
                "found",
                "Whether the member is in the server.",
                json!(true),
            )];
            let member = shared_group("member");
            variables.extend(prefixed(&format!("{prefix}member."), member, true));
            variables
        }
        Action::GetInfractions(_) => {
            let entries = &shared_group("infraction_list")["infraction_list_entries"];
            vec![
                output("count", "How many infractions were found.", json!(2)),
                list_variable(
                    format!("{prefix}infractions"),
                    "The infractions, newest first.",
                    entries.items.clone(),
                ),
            ]
        }
        Action::Punish(_) => [result("the punishment"), infraction()].concat(),
        Action::UpdateInfraction(_) => [result("the update"), infraction()].concat(),
        Action::AddRoles(_) | Action::RemoveRoles(_) => result("the role change"),
        Action::DirectMessage(_) => {
            let mut variables = result("the direct message");
            variables.push(nullable(output(
                "message.id",
                "The ID of the sent message, or empty when it failed.",
                json!("345678901234567890"),
            )));
            variables
        }
        Action::ManageMessage(_) => result("the message change"),
        Action::EditMessage(_) => result("the edit"),
        Action::DeleteInfraction(_) => result("the deletion"),
        Action::SetNickname(_) => result("the nickname change"),
        Action::Timeout(_) => result("the timeout"),
        Action::Lookup(_) => vec![
            output("found", "Whether the table has the key.", json!(true)),
            nullable(output(
                "key",
                "The entry's key, which is useful when it was picked at random.",
                json!("rules"),
            )),
            nullable(output(
                "value",
                "The entry's value, or empty when missing.",
                json!("A value"),
            )),
        ],
        Action::Recall(_) => vec![
            output("found", "Whether a value is stored.", json!(true)),
            nullable(output(
                "value",
                "The stored value as text, or empty when none is stored.",
                json!("A value"),
            )),
        ],
        Action::Prompt(prompt) => {
            let first = &prompt.choices[..].first();
            let value = first.map_or("confirm", |choice| &choice.value);
            let label = first.map_or("Confirm", |choice| &choice.label);
            let mut variables = vec![
                output(
                    "choice",
                    "The value of the button that was pressed, or the first option chosen.",
                    json!(value),
                ),
                text_list_variable(
                    format!("{prefix}choices"),
                    "The values of every option chosen in a menu, or the pressed button's value.",
                ),
                output(
                    "session",
                    "An ID unique to this prompt, for keys such as votes.",
                    json!("4f1c2a"),
                ),
                output(
                    "choice.label",
                    "The label of the button that was pressed.",
                    json!(label),
                ),
            ];

            let member = shared_group("member");
            variables.extend(prefixed(&format!("{prefix}user."), member, false));

            let forms = prompt
                .choices
                .iter()
                .filter_map(|choice| choice.form.as_ref());
            let names: IndexSet<&str> = forms
                .flat_map(|form| &form.fields)
                .map(|field| field.name.as_str())
                .collect();
            variables.extend(names.into_iter().map(|name| {
                nullable(output(
                    &format!("form.{name}"),
                    &format!(
                        "The answer to the \"{name}\" field, or empty when the button had no form."
                    ),
                    json!("An answer"),
                ))
            }));

            variables
        }
        Action::Leaderboard(_) => {
            let entry = [
                variable("rank", "The member's place, starting at 1.", 1),
                variable("user_id", "The member's ID.", "123456789012345678"),
                variable(
                    "user_mention",
                    "A mention of the member.",
                    "<@123456789012345678>",
                ),
                variable("value", "The member's stored value.", "12"),
            ];

            vec![
                output("count", "How many members are ranked.", json!(3)),
                list_variable(
                    format!("{prefix}entries"),
                    "The ranked members, best first.",
                    entry.into_iter().collect(),
                ),
            ]
        }
        _ => Vec::new(),
    };

    variables.into_iter().collect()
}

impl Step {
    /// What the step leaves for later ones, which is nothing without an ID.
    fn variables(&self) -> VariableGroup {
        self.id
            .as_ref()
            .map(|id| step_variables(id, &self.action))
            .unwrap_or_default()
    }
}

// Commands to start from. They're written as settings are saved, with only what isn't a default.

choices! {
    pub enum Preset {
        Blank,
        Warn,
        Mute,
        Kick,
        Ban,
        Unmute,
        Unban,
        MemberReview = "Member review",
    }
}

/// The permission a punishment needs, as with the built-in commands.
pub fn permission_for(punishment: Punishment) -> Permission {
    match punishment {
        Punishment::Warn | Punishment::Mute | Punishment::Unmute => Permission::ModerateMembers,
        Punishment::Kick => Permission::KickMembers,
        Punishment::Ban | Punishment::Unban => Permission::BanMembers,
    }
}

impl Preset {
    /// Makes a command to edit.
    pub fn command(self, name: &str) -> Value {
        let action = match self {
            Self::Blank => {
                return json!({
                    "name": name,
                    "description": "A custom command.",
                    "steps": [
                        { "type": "Reply", "template": { "content": "Hello, ${executor_mention}!" } },
                    ],
                });
            }
            Self::MemberReview => return member_review(name),
            Self::Warn => Punishment::Warn,
            Self::Mute => Punishment::Mute,
            Self::Kick => Punishment::Kick,
            Self::Ban => Punishment::Ban,
            Self::Unmute => Punishment::Unmute,
            Self::Unban => Punishment::Unban,
        };

        punishing_command(&Punishing {
            name,
            action: &json!(action),
            description: None,
            fixed: None,
        })
    }
}

/// A command that punishes a member.
pub(crate) struct Punishing<'a> {
    pub(crate) name: &'a str,
    /// Saved settings can hold anything here. Checking the command says what's wrong with it.
    pub(crate) action: &'a Value,
    pub(crate) description: Option<&'a str>,
    /// The reason and duration it always uses, instead of asking for them.
    pub(crate) fixed: Option<(&'a str, &'a str)>,
}

pub(crate) fn punishing_command(command: &Punishing<'_>) -> Value {
    let verb = command.action.as_str().unwrap_or_default();
    let permission = Punishment::ALL
        .iter()
        .find(|punishment| json!(punishment) == *command.action)
        .map(|punishment| permission_for(*punishment));
    let target = if verb == "Unban" { "user" } else { "member" };

    let mut arguments = vec![json!({
        "name": target,
        "description": if verb == "Unban" {
            "The user to unban.".to_owned()
        } else {
            format!("The member to {}.", verb.to_lowercase())
        },
        "type": target,
        "required": true,
    })];

    let has_duration = command.fixed.is_none() && matches!(verb, "Warn" | "Mute" | "Ban");
    if has_duration {
        arguments.push(json!({
            "name": "duration",
            "description": if verb == "Mute" { "How long to mute them." } else { "When it expires." },
            "type": "duration",
        }));
    }

    if command.fixed.is_none() {
        arguments.push(json!({ "name": "reason", "description": "Why.", "type": "text" }));
    }

    let (reason, duration) = command.fixed.unwrap_or((
        "${args.reason}",
        if has_duration { "${args.duration}" } else { "" },
    ));

    json!({
        "name": command.name,
        "description": command
            .description
            .map_or_else(|| format!("{verb} a member."), str::to_owned),
        "permissions": [permission],
        "arguments": arguments,
        "steps": [{
            "type": "Punish",
            "id": "punishment",
            "action": command.action,
            "user": format!("args.{target}"),
            "reason": reason,
            "duration": duration,
            "respond": true,
        }],
    })
}

/// Sums up a member's recent infractions.
fn member_review(name: &str) -> Value {
    json!({
        "name": name,
        "description": "Review a member's recent infractions.",
        "permissions": ["ModerateMembers"],
        "ephemeral": true,
        "arguments": [{
            "name": "member",
            "description": "The member to review.",
            "type": "member",
            "required": true,
        }],
        "steps": [
            { "type": "GetInfractions", "id": "history", "user": "args.member", "limit": 5 },
            {
                "type": "If",
                "condition": "steps.history.count == 0",
                "then": [
                    {
                        "type": "Reply",
                        "template": { "content": "${args.member.mention} has no infractions." },
                    },
                    { "type": "Stop" },
                ],
            },
            {
                "type": "Reply",
                "template": {
                    "embeds": [{
                        "title": "${args.member.display_name}",
                        "description": "Their ${steps.history.count} most recent infractions.",
                        "fields": {
                            "$each": "steps.history.infractions",
                            "$as": "entry",
                            "$template": { "name": "${entry.title}", "value": "${entry.value}" },
                        },
                    }],
                },
            },
        ],
    })
}
