//! The steps a command is built from.

use std::sync::Arc;

use repaint_responses::Object;
use repaint_text::parse_duration;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use super::{argument_name, scalar, step_id};
use crate::actions::{at, duration_within, template};
use crate::expressions;
use crate::rules::{
    Kept, PathPart, Rule, boolean, choices, id, int, list, settings, switch, text, variants,
};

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
    pub(super) fn rule() -> Rule {
        static RULE: Kept = Kept::new(|| Action::rule_with(|| vec![("id", step_id().or_null())]));
        Rule::shared(|| &RULE)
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
