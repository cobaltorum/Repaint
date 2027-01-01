//! Checks a command's steps against the variables each can use, and gets them ready to run.

use std::{
    collections::{HashMap, HashSet},
    sync::Arc,
};

use indexmap::{IndexMap, IndexSet};
use repaint_responses::{
    Compiled, Format, Kind, Object, Rendered, TemplateError, VariableDefinition, VariableGroup,
    VariableType, Variables, compile,
};
use repaint_text::{format_number, parse_duration, parse_number, trim};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use super::{
    Action, Allowed, Argument, ArgumentType, CustomCommand, ForEach, Lookup, MAX_DEPTH, MAX_STEPS,
    Message, MessageKind, Presses, Prompt, PromptInput, Punishment, SetVariable, Step, Steps,
    StoreOperation, Switch, Table, argument_variables, base_variables, item_variables,
};
use crate::{
    actions::{at, or_empty, text_list_variable, variable},
    expressions::{Base, Expression, Outside, Type, is_truthy, to_text},
    rules::{
        Issue, Issues, PathPart, Settings, from_checked, join, json_number, json_text, object,
    },
};

/// A step that's ready to run.
#[derive(Debug)]
pub struct Plan {
    pub step: Arc<Step>,
    /// Its expressions, by field, such as `user` or `choices.0.disabled`.
    pub expressions: HashMap<String, Expression>,
    /// Its text with variables in it, by field.
    pub texts: HashMap<String, Compiled>,
    pub message: Option<Compiled>,
    /// The steps inside it, in the order of [`Step::branches`].
    pub branches: Vec<Vec<Plan>>,
}

/// The variables each step can use, by its path, such as `steps.0.then.1`.
pub type Scopes = IndexMap<String, Arc<VariableGroup>>;

impl CustomCommand {
    /// Reads a command whose steps may still have problems, such as one that's being written.
    pub fn read_draft(value: Value) -> Result<Self, Vec<Issue>> {
        from_checked(object(Self::fields()).apply(value)?)
    }

    /// Gets the steps ready to run, or says what's wrong with them.
    pub fn plan(&self) -> Result<Vec<Plan>, Vec<Issue>> {
        let mut issues = Issues::default();
        let (steps, _) = check(self, &mut issues);
        let issues = issues.into_vec();
        if issues.is_empty() {
            Ok(steps)
        } else {
            Err(issues)
        }
    }

    /// The variables each step can use, and those that a step added to the end of a list could.
    pub fn scopes(&self) -> Scopes {
        check(self, &mut Issues::default()).1
    }
}

pub(crate) fn check_steps(command: &CustomCommand, issues: &mut Issues) {
    check(command, issues);
}

fn check(command: &CustomCommand, issues: &mut Issues) -> (Vec<Plan>, Scopes) {
    check_arguments(&command.arguments, issues);
    check_messages(command, issues);

    let mut scope = base_variables().clone();
    if !command.arguments.is_empty() {
        let variables = command.arguments.iter().flat_map(argument_variables);
        Arc::make_mut(&mut scope).extend(variables);
    }

    let mut planner = Planner {
        issues,
        scopes: Scopes::new(),
        ids: HashSet::new(),
        kinds: HashMap::new(),
        count: 0,
    };

    let (steps, _) = planner.steps(&command.steps, &mut scope, &at!["steps"], 0);

    (steps, planner.scopes)
}

fn check_arguments(arguments: &[Argument], issues: &mut Issues) {
    let mut names = HashSet::new();
    let mut shorts = HashSet::new();
    let mut has_optional = false;
    let mut has_text = false;

    for (index, argument) in arguments.iter().enumerate() {
        if !names.insert(&argument.name) {
            issues.add(
                at!["arguments", index, "name"],
                format!("\"{}\" is already an argument.", argument.name),
            );
        }

        if let Some(short) = &argument.short
            && !shorts.insert(short)
        {
            issues.add(
                at!["arguments", index, "short"],
                format!("-{short} is already used."),
            );
        }

        if argument.required && has_optional {
            issues.add(
                at!["arguments", index, "required"],
                "Required arguments must come before optional ones.",
            );
        }

        has_optional |= !argument.required;

        if argument.flag {
            continue;
        }

        if has_text {
            issues.add(
                at!["arguments", index],
                "A rest-of-message argument must be the last positional argument.",
            );
        }

        has_text |= argument.r#type == ArgumentType::Text;
    }
}

fn check_messages(command: &CustomCommand, issues: &mut Issues) {
    let mut check = |kind: MessageKind, message: &Option<Message>, path: &[PathPart]| {
        let path = [path, &at![json!(kind).as_str().unwrap_or_default()]].concat();
        match message {
            None => {}
            Some(Message::Response { response }) => {
                if !kind.allows(response) {
                    issues.add(
                        [path, at!["response"].into()].concat(),
                        "This response doesn't exist or needs details this message can't give it.",
                    );
                }
            }
            Some(Message::Template { template }) => {
                if let Err(error) = kind.compile(template) {
                    issues.add(
                        [&path[..], &at!["template"], &error.path].concat(),
                        reword(error),
                    );
                }
            }
        }
    };

    for (index, argument) in command.arguments.iter().enumerate() {
        let path = at!["arguments", index, "messages"];
        check(MessageKind::Missing, &argument.messages.missing, &path);
        check(MessageKind::Invalid, &argument.messages.invalid, &path);
    }

    let messages = &command.messages;

    for (kind, message) in [
        (MessageKind::Cooldown, &messages.cooldown),
        (MessageKind::Failed, &messages.failed),
        (MessageKind::Done, &messages.done),
        (MessageKind::Denied, &messages.denied),
        (MessageKind::Expired, &messages.expired),
        (MessageKind::NotAllowed, &messages.not_allowed),
        (MessageKind::AlreadyPressed, &messages.already_pressed),
    ] {
        check(kind, message, &at!["messages"]);
    }
}

/// Words a template's problem for someone who writes commands.
fn reword(error: TemplateError) -> String {
    let unknown = error
        .message
        .strip_prefix("Unknown response variable \"")
        .and_then(|rest| rest.strip_suffix("\"."));
    match unknown {
        Some(name) => format!("\"{name}\" isn't available here."),
        None => error.message,
    }
}

/// The variables some steps can use. Copied only when a step adds one.
type Scope = Arc<VariableGroup>;

/// What's known where a list of steps ends.
struct Branch {
    scope: Scope,
    /// Whether the command always ends in it.
    ends: bool,
}

/// What an expression has to give.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Expected {
    /// A Discord ID, which is text.
    Id,
    /// The ID of one of Repaint's own records, which is a number.
    RecordId,
    Anything,
}

/// Walks through steps in the order they run, keeping track of which variables exist.
struct Planner<'i> {
    issues: &'i mut Issues,
    scopes: Scopes,
    ids: HashSet<String>,
    /// What each variable set by a step holds, which can't change halfway.
    kinds: HashMap<String, Base>,
    count: usize,
}

impl Planner<'_> {
    /// Plans steps that run one after another, adding what they leave to `scope`.
    fn steps(
        &mut self,
        steps: &Steps,
        scope: &mut Scope,
        path: &[PathPart],
        depth: usize,
    ) -> (Vec<Plan>, bool) {
        if depth > MAX_DEPTH {
            self.issues.add(
                path,
                format!("Steps can nest at most {MAX_DEPTH} levels deep."),
            );
        }

        let mut plans = Vec::with_capacity(steps.len());
        let mut ends = false;
        for (index, step) in steps.iter().enumerate() {
            let path = [path, &at![index]].concat();
            if ends {
                self.issues.add(
                    path,
                    "This step never runs, because the command always stops before it.",
                );
                continue;
            }

            self.count += 1;

            if self.count == MAX_STEPS + 1 {
                self.issues.add(
                    &path[..],
                    format!("Commands can have at most {MAX_STEPS} steps."),
                );
            }

            self.scopes.insert(join(&path), scope.clone());

            let mut planned = Planned {
                planner: self,
                plan: Plan {
                    step: step.clone(),
                    expressions: HashMap::new(),
                    texts: HashMap::new(),
                    message: None,
                    branches: Vec::new(),
                },
                path: &path,
                depth,
            };

            ends = planned.step(step, scope);
            plans.push(planned.plan);
        }

        // Where the editor adds a step to the end.
        self.scopes
            .insert(join(&[path, &at![steps.len()]].concat()), scope.clone());

        (plans, ends)
    }
}

/// One step while it's being planned.
struct Planned<'p, 'i> {
    planner: &'p mut Planner<'i>,
    plan: Plan,
    path: &'p [PathPart],
    depth: usize,
}

impl Planned<'_, '_> {
    /// Plans the step, and says whether the command always ends in it.
    fn step(&mut self, step: &Step, scope: &mut Scope) -> bool {
        if let Some(id) = &step.id
            && !self.planner.ids.insert(id.clone())
        {
            self.report(
                &at!["id"],
                format!("Another step is already named \"{id}\"."),
            );
        }

        let ends = self.action(step, scope);

        // A prompt's results are only known where its buttons' steps are.
        if !matches!(step.action, Action::Prompt(_)) {
            let variables = step.variables();
            if !variables.is_empty() {
                Arc::make_mut(scope).extend(variables);
            }
        }

        ends
    }

    fn action(&mut self, step: &Step, scope: &mut Scope) -> bool {
        use Expected::{Anything, Id, RecordId};

        match &step.action {
            Action::Reply(step) => self.message(&step.template, scope),
            Action::Fail(step) => {
                self.message(&step.template, scope);
                return true;
            }
            Action::Stop(_) => return true,
            Action::SendMessage(step) => {
                self.expression("channel", &step.channel, scope, Id);
                self.message(&step.template, scope);
            }
            Action::SetVariable(step) => self.set_variable(step, scope),
            Action::If(step) => {
                self.expression("condition", &step.condition, scope, Anything);
                let then = self.branch(&step.then, scope.clone(), &at!["then"]);
                let otherwise = self.branch(&step.r#else, scope.clone(), &at!["else"]);
                merge(scope, &[&then, &otherwise]);
                return then.ends && otherwise.ends;
            }
            Action::Switch(step) => return self.switch(step, scope),
            Action::GetMember(step) => {
                self.expression("user", &step.user, scope, Id);
            }
            Action::GetInfractions(step) => {
                self.expression("user", &step.user, scope, Id);
            }
            Action::AddRoles(step) | Action::RemoveRoles(step) => {
                self.expression("user", &step.user, scope, Id);
            }
            Action::Punish(step) => {
                self.expression("user", &step.user, scope, Id);
                self.text("reason", &step.reason, scope);
                self.text("duration", &step.duration, scope);
                let is_instant = matches!(
                    step.action,
                    Punishment::Kick | Punishment::Unmute | Punishment::Unban
                );

                if is_instant && !trim(&step.duration).is_empty() {
                    self.report(
                        &at!["duration"],
                        format!("{:?} doesn't take a duration.", step.action),
                    );
                }
            }
            Action::DirectMessage(step) => {
                self.expression("user", &step.user, scope, Id);
                self.message(&step.template, scope);
            }
            Action::ManageMessage(step) => {
                self.expression("channel", &step.channel, scope, Id);
                self.expression("message", &step.message, scope, Id);
            }
            Action::UpdateInfraction(step) => {
                self.expression("infraction", &step.infraction, scope, RecordId);
                self.text("reason", &step.reason, scope);
                self.text("duration", &step.duration, scope);
            }
            Action::DeleteInfraction(step) => {
                self.expression("infraction", &step.infraction, scope, RecordId);
            }
            Action::SetNickname(step) => {
                self.expression("user", &step.user, scope, Id);
                self.text("nickname", &step.nickname, scope);
            }
            Action::Timeout(step) => {
                self.expression("user", &step.user, scope, Id);
                self.text("duration", &step.duration, scope);
            }
            Action::Wait(_) => {}
            Action::Prompt(prompt) => return self.prompt(step, prompt, scope),
            Action::EditMessage(step) => {
                self.expression("channel", &step.channel, scope, Id);
                self.expression("message", &step.message, scope, Id);
                self.message(&step.template, scope);
            }
            Action::Lookup(step) => {
                if !step.random && trim(&step.key).is_empty() {
                    self.report(
                        &at!["key"],
                        "Enter the key to look up, or pick an entry at random.",
                    );
                }
                self.text("key", &step.key, scope);
            }
            Action::Remember(step) => {
                let problems = self.planner.issues.len();
                self.expression("user", &step.user, scope, Id);
                let kind = self.expression("value", &step.value, scope, Anything);
                if kind.is_some_and(|kind| matches!(kind.base, Base::Items | Base::List)) {
                    self.report(
                        &at!["value"],
                        "Lists can't be stored. Store a single value, or join() a list into text.",
                    );
                }

                self.text("key", &step.key, scope);

                let adds = step.operation == StoreOperation::Add;

                if adds && self.planner.issues.len() == problems && kind != Some(Type::NUMBER) {
                    self.report(
                        &at!["value"],
                        "Adding needs a number. Use coalesce(value, 0) for values that may be empty.",
                    );
                }
            }
            Action::Recall(step) | Action::Forget(step) => {
                self.expression("user", &step.user, scope, Id);
                self.text("key", &step.key, scope);
            }
            Action::Leaderboard(step) => self.text("key", &step.key, scope),
            Action::Schedule(step) => {
                // These steps run on their own later, so what they set stays with them.
                self.branch(&step.steps, scope.clone(), &at!["steps"]);
            }
            Action::Repeat(step) => {
                self.expression("condition", &step.condition, scope, Anything);
                let turn = self.branch(&step.steps, scope.clone(), &at!["steps"]);
                merge(scope, &[&turn, &no_turns(scope)]);
            }
            Action::ForEach(step) => self.for_each(step, scope),
        }

        false
    }

    /// Plans steps inside this one.
    fn branch(&mut self, steps: &Steps, mut scope: Scope, path: &[PathPart]) -> Branch {
        let path = [self.path, path].concat();
        let (plans, ends) = self.planner.steps(steps, &mut scope, &path, self.depth + 1);
        self.plan.branches.push(plans);
        Branch { scope, ends }
    }

    fn set_variable(&mut self, step: &SetVariable, scope: &mut Scope) {
        let Some(kind) = self.expression("value", &step.value, scope, Expected::Anything) else {
            return;
        };
        if kind.base == Base::Items {
            return self.report(
                &at!["value"],
                "Variables can hold lists of text, but not lists from steps. Use For each on the step's list.",
            );
        }

        let base = match kind.base {
            Base::Empty => Base::Text,
            base => base,
        };
        let name = format!("vars.{}", step.name);
        let earlier = *self.planner.kinds.entry(name.clone()).or_insert(base);
        if earlier != base {
            return self.report(
                &at!["value"],
                format!(
                    "{name} was set to {} earlier, so it can't hold {} here.",
                    Type::of(earlier).describe(),
                    kind.describe()
                ),
            );
        }

        let description = format!("The value set by the \"{}\" variable step.", step.name);
        let (name, mut definition) = match base {
            Base::List => text_list_variable(
                name,
                format!("The list set by the \"{}\" variable step.", step.name),
            ),
            Base::Number => variable(name, description, 1),
            Base::Boolean => variable(name, description, true),
            _ => variable(name, description, "value"),
        };

        if kind.nullable {
            definition = or_empty(&definition);
        }

        Arc::make_mut(scope).insert(name, definition);
    }

    fn switch(&mut self, step: &Switch, scope: &mut Scope) -> bool {
        let kind = self.expression("value", &step.value, scope, Expected::Anything);
        let mut seen = HashSet::new();
        let mut branches = Vec::new();

        for (index, case) in step.cases.iter().enumerate() {
            for (position, value) in case.values.iter().enumerate() {
                let path = at!["cases", index, "values", position];
                let text = json_text(value);
                if !seen.insert(text.clone()) {
                    self.report(&path, format!("{text} is already a case."));
                }

                let base = match value {
                    Value::String(_) => Base::Text,
                    Value::Number(_) => Base::Number,
                    _ => Base::Boolean,
                };

                if let Some(kind) = kind
                    && kind.base != Base::Empty
                    && kind.base != base
                {
                    self.report(
                        &path,
                        format!(
                            "This value is never matched, since the switch value is {}.",
                            kind.describe()
                        ),
                    );
                }
            }

            let path = at!["cases", index, "steps"];
            branches.push(self.branch(&case.steps, scope.clone(), &path));
        }

        branches.push(self.branch(&step.default, scope.clone(), &at!["default"]));

        merge(scope, &branches.iter().collect::<Vec<_>>());

        branches.iter().all(|branch| branch.ends)
    }

    fn for_each(&mut self, step: &ForEach, scope: &mut Scope) {
        let list = scope.get(&step.list).cloned();
        let Some(list) = list.filter(|list| list.kind == VariableType::Collection) else {
            return self.report(
                &at!["list"],
                format!("\"{}\" isn't a list available here.", step.list),
            );
        };

        let item = item_variables(&step.r#as, &list.items);
        let names: Vec<String> = item.iter().map(|(name, _)| name.clone()).collect();
        let mut inner = scope.clone();
        Arc::make_mut(&mut inner).extend(item);
        let mut turn = self.branch(&step.steps, inner, &at!["steps"]);

        // The item is gone after the last turn.
        let inner = Arc::make_mut(&mut turn.scope);
        for name in names {
            inner.shift_remove(&name);
        }

        merge(scope, &[&turn, &no_turns(scope)]);
    }

    fn prompt(&mut self, step: &Step, prompt: &Prompt, scope: &mut Scope) -> bool {
        let results = step.variables();
        let mut values = HashSet::new();
        let mut branches = Vec::new();

        for (index, choice) in prompt.choices.iter().enumerate() {
            if !values.insert(&choice.value) {
                self.report(
                    &at!["choices", index, "value"],
                    format!("Another button already uses \"{}\".", choice.value),
                );
            }

            let mut names = HashSet::new();
            let fields = choice.form.iter().flat_map(|form| &form.fields);
            for (position, field) in fields.enumerate() {
                if !names.insert(&field.name) {
                    self.report(
                        &at!["choices", index, "form", "fields", position, "name"],
                        format!("\"{}\" is already a field.", field.name),
                    );
                }
            }

            let mut inner = scope.clone();
            if !results.is_empty() {
                Arc::make_mut(&mut inner).extend(results.clone());
            }

            let path = at!["choices", index, "steps"];
            branches.push(self.branch(&choice.steps, inner, &path));
        }

        // What runs when it expires knows which prompt it was, for keys such as votes.
        let mut inner = scope.clone();
        if let Some(id) = &step.id {
            let session = format!("steps.{id}.session");
            if let Some(definition) = results.get(&session) {
                Arc::make_mut(&mut inner).insert(session, definition.clone());
            }
        }

        let expired = self.branch(&prompt.expired, inner, &at!["expired"]);

        // A prompt that's answered once goes on after its button's steps. When it can be answered
        // many times, each press runs on its own and the command goes on once it expires.
        if prompt.presses == Presses::Many {
            branches = vec![expired];
        }

        merge(scope, &branches.iter().collect::<Vec<_>>());

        if prompt.input == PromptInput::Menu {
            self.check_menu(prompt);
        } else if prompt
            .choices
            .len()
            .div_ceil(prompt.columns.max(1) as usize)
            > 5
        {
            self.report(
                &at!["columns"],
                "Discord shows at most 5 rows of buttons. Put more buttons in each row.",
            );
        }

        if prompt.allowed == Allowed::Member {
            self.expression("allowed_user", &prompt.allowed_user, scope, Expected::Id);
        }

        self.message(&prompt.template, scope);

        for (index, choice) in prompt.choices.iter().enumerate() {
            self.text_at(&at!["choices", index, "label"], &choice.label, scope);
            let disabled = match choice.disabled.as_str() {
                "" => "false",
                disabled => disabled,
            };
            let path = at!["choices", index, "disabled"];
            self.expression_at(&path, disabled, scope, Expected::Anything);

            if !trim(&choice.description).is_empty() {
                let path = at!["choices", index, "description"];
                self.text_at(&path, &choice.description, scope);
            }
        }

        branches.iter().all(|branch| branch.ends)
    }

    fn check_menu(&mut self, prompt: &Prompt) {
        if prompt.min_choices > prompt.max_choices {
            self.report(
                &at!["min_choices"],
                "The minimum can't be above the maximum.",
            );
        }

        let count = prompt.choices.len();
        if prompt.max_choices > count as i64 {
            self.report(
                &at!["max_choices"],
                format!("The menu has {count} option(s), so members can't choose more."),
            );
        }

        for (index, choice) in prompt.choices.iter().enumerate() {
            if choice.form.is_some() {
                self.report(
                    &at!["choices", index, "form"],
                    "Menu options can't open forms. Use buttons for that.",
                );
            }

            if !choice.disabled.is_empty() {
                self.report(
                    &at!["choices", index, "disabled"],
                    "Menu options can't be greyed out. Use buttons for that.",
                );
            }

            // Every chosen option's steps run in turn, so none can wait for an answer.
            if prompt.max_choices > 1 && has_prompt(&choice.steps) {
                self.report(
                    &at!["choices", index, "steps"],
                    "When members can choose several options, the options' steps can't ask with another prompt. Put it after the menu.",
                );
            }
        }
    }

    fn expression(
        &mut self,
        field: &str,
        source: &str,
        scope: &Scope,
        expected: Expected,
    ) -> Option<Type> {
        self.expression_at(&at![field], source, scope, expected)
    }

    fn expression_at(
        &mut self,
        field: &[PathPart],
        source: &str,
        scope: &Scope,
        expected: Expected,
    ) -> Option<Type> {
        let resolve = |name: &str| scope.get(name).map(|found| Type::of_variable(found));
        let expression = match Expression::compile(source, resolve) {
            Ok(expression) => expression,
            Err(error) => {
                self.report(field, error.message);
                return None;
            }
        };

        let kind = expression.kind;
        let is_expected = match expected {
            Expected::Id => matches!(kind.base, Base::Text | Base::Empty),
            Expected::RecordId => matches!(kind.base, Base::Number | Base::Empty),
            Expected::Anything => true,
        };
        if !is_expected {
            self.report(field, format!("This needs an ID, not {}.", kind.describe()));
            return None;
        }

        self.plan.expressions.insert(join(field), expression);

        Some(kind)
    }

    fn message(&mut self, template: &Object, scope: &Scope) {
        match compile_in(template, scope) {
            Ok(message) => self.plan.message = Some(message),
            Err(error) => {
                let path = [&at!["template"], &error.path[..]].concat();
                self.report(&path, reword(error));
            }
        }
    }

    fn text(&mut self, field: &str, text: &str, scope: &Scope) {
        self.text_at(&at![field], text, scope);
    }

    fn text_at(&mut self, field: &[PathPart], text: &str, scope: &Scope) {
        let template = Object::from_iter([("content".to_owned(), text.into())]);
        match compile_in(&template, scope) {
            Ok(text) => {
                self.plan.texts.insert(join(field), text);
            }
            Err(error) => self.report(field, reword(error)),
        }
    }

    fn report(&mut self, field: &[PathPart], message: impl Into<String>) {
        self.planner
            .issues
            .add([self.path, field].concat(), message);
    }
}

fn compile_in(template: &Object, scope: &Scope) -> Result<Compiled, TemplateError> {
    let variables = Variables::new(vec![scope.clone()]);
    compile(template, &variables, Kind::Normal, Format::Message, true)
}

fn has_prompt(steps: &Steps) -> bool {
    steps.iter().any(|step| {
        matches!(step.action, Action::Prompt(_))
            || step.branches().iter().any(|(_, steps)| has_prompt(steps))
    })
}

/// A loop that never took a turn.
fn no_turns(scope: &Scope) -> Branch {
    Branch {
        scope: scope.clone(),
        ends: false,
    }
}

/// Works out which variables exist after branches. One that only some of them set may be empty.
/// Branches that end the command don't count, since nothing runs after them.
fn merge(scope: &mut Scope, branches: &[&Branch]) {
    let going_on: Vec<&Scope> = branches
        .iter()
        .filter(|branch| !branch.ends)
        .map(|branch| &branch.scope)
        .collect();

    // Most steps in a branch set nothing.
    if going_on.iter().all(|branch| Arc::ptr_eq(branch, scope)) {
        return;
    }

    let is_nullable = |definition: &Arc<VariableDefinition>| {
        definition.nullable && definition.kind != VariableType::Collection
    };

    let names: IndexSet<&String> = going_on.iter().flat_map(|branch| branch.keys()).collect();
    let mut merged = VariableGroup::clone(scope);
    for name in names {
        let found: Vec<_> = going_on
            .iter()
            .filter_map(|branch| branch.get(name))
            .collect();
        let mut may_be_empty = found.iter().any(|definition| is_nullable(definition));

        let definition = match scope.get(name) {
            Some(definition) => definition,
            None => {
                let first = found[0];
                if found.iter().any(|other| other.kind != first.kind) {
                    continue;
                }
                may_be_empty |= found.len() < going_on.len();
                first
            }
        };

        let definition = if may_be_empty {
            or_empty(definition)
        } else {
            definition.clone()
        };
        merged.insert(name.clone(), definition);
    }

    *scope = Arc::new(merged);
}

// Runs a command against examples without touching Discord, so that whoever builds it can see what
// it would do.

/// The most steps a test runs.
const MAX_TEST_STEPS: usize = 250;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
pub enum Outcome {
    Completed,
    Stopped,
    Failed,
    Paused,
    Errored,
}

/// How a test went.
#[derive(Debug, Serialize)]
pub struct TestRun {
    pub outcome: Outcome,
    /// Why it ended early.
    pub reason: Option<String>,
    /// What happened, in order.
    pub entries: Vec<TestEntry>,
}

#[derive(Debug, Serialize)]
pub struct TestEntry {
    /// Which step it was, such as `steps.2.then.0`.
    pub path: String,
    /// How many steps it's inside of.
    pub depth: usize,
    #[serde(rename = "type")]
    pub kind: &'static str,
    /// What happened, in words.
    pub detail: String,
    /// What a message it sent says.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
    #[serde(flatten)]
    pub prompt: Option<TestPrompt>,
}

/// The buttons of a prompt, so that the test can press another one.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TestPrompt {
    /// The buttons' labels.
    pub choices: Vec<String>,
    /// Which of them were greyed out.
    pub disabled: Vec<bool>,
    pub chosen: usize,
    /// What to press another button by in [`TestInput::presses`].
    pub press_key: String,
    pub columns: i64,
}

#[derive(Debug, Deserialize)]
pub struct TestInput {
    /// What was typed for each argument, by its name.
    pub args: HashMap<String, String>,
    pub tables: Vec<Table>,
    /// Which button to press each time a prompt shows, by its path and how many times it showed,
    /// such as `steps.3#2`. The first one unless it's here.
    #[serde(default)]
    pub presses: HashMap<String, usize>,
}

/// Why a test ended before its last step.
struct End(Outcome, String);

#[derive(PartialEq, Eq)]
enum Flow {
    Continue,
    Stop,
}

impl CustomCommand {
    pub fn test(&self, input: &TestInput, outside: &mut Outside<'_>) -> TestRun {
        let Ok(steps) = self.plan() else {
            return TestRun {
                outcome: Outcome::Errored,
                reason: Some("Fix the command's problems before testing it.".to_owned()),
                entries: Vec::new(),
            };
        };

        let mut test = Test {
            name: &self.name,
            input,
            outside,
            values: starting_values(self, input),
            shown: HashMap::new(),
            steps: 0,
            entries: Vec::new(),
        };

        let (outcome, reason) = match test.steps(&steps, "steps", 0) {
            Ok(Flow::Continue) => (Outcome::Completed, None),
            Ok(Flow::Stop) => (Outcome::Stopped, None),
            Err(End(outcome, reason)) => (outcome, Some(reason)),
        };

        TestRun {
            outcome,
            reason,
            entries: test.entries,
        }
    }
}

fn starting_values(command: &CustomCommand, input: &TestInput) -> Object {
    let mut values = Object::new();
    set_examples(&mut values, base_variables());
    values.insert("command_name".to_owned(), json!(command.name));

    for argument in &command.arguments {
        set_examples(&mut values, &argument_variables(argument));
        let name = format!("args.{}", argument.name);
        let typed = trim(input.args.get(&argument.name).map_or("", String::as_str));

        if !typed.is_empty() {
            if argument.r#type == ArgumentType::Duration {
                let duration = parse_duration(typed).map_or(Value::Null, json_number);
                values.insert(format!("{name}.ms"), duration);
            }
            values.insert(name, read_typed(argument.r#type, typed));
        } else if let Some(default) = &argument.default {
            values.insert(name, default.clone());
        } else if argument.r#type == ArgumentType::Boolean {
            values.insert(name, json!(false));
        } else if !argument.required {
            values.insert(name, Value::Null);
        }
    }

    values
}

/// Turns typed text into an argument's value.
fn read_typed(kind: ArgumentType, typed: &str) -> Value {
    match kind {
        ArgumentType::Integer | ArgumentType::Number => {
            parse_number(typed).map_or(Value::Null, json_number)
        }
        ArgumentType::Boolean => {
            json!(["true", "yes", "y", "on"].contains(&typed.to_lowercase().as_str()))
        }
        ArgumentType::User | ArgumentType::Member | ArgumentType::Channel | ArgumentType::Role => {
            let mut numbers = typed.split(|character: char| !character.is_ascii_digit());
            let id = numbers.find(|number| number.len() >= 17);
            json!(id.map_or(typed, |id| &id[..id.len().min(20)]))
        }
        _ => json!(typed),
    }
}

fn set_examples(values: &mut Object, variables: &VariableGroup) {
    values.extend(
        variables
            .iter()
            .map(|(name, definition)| (name.clone(), definition.example.clone())),
    );
}

struct Test<'t, 'o> {
    name: &'t str,
    input: &'t TestInput,
    outside: &'t mut Outside<'o>,
    values: Object,
    /// How many times each prompt showed, by its path.
    shown: HashMap<String, usize>,
    steps: usize,
    entries: Vec<TestEntry>,
}

impl Test<'_, '_> {
    fn steps(&mut self, steps: &[Plan], path: &str, depth: usize) -> Result<Flow, End> {
        for (index, step) in steps.iter().enumerate() {
            self.steps += 1;
            if self.steps > MAX_TEST_STEPS {
                return Err(End(
                    Outcome::Errored,
                    format!("The command ran more than {MAX_TEST_STEPS} steps."),
                ));
            }
            if self.step(step, &format!("{path}.{index}"), depth)? == Flow::Stop {
                return Ok(Flow::Stop);
            }
        }

        Ok(Flow::Continue)
    }

    fn step(&mut self, plan: &Plan, path: &str, depth: usize) -> Result<Flow, End> {
        // Real results would take the place of these.
        if !matches!(plan.step.action, Action::Prompt(_)) {
            set_examples(&mut self.values, &plan.step.variables());
        }

        let mut message = None;
        let detail = match &plan.step.action {
            Action::Reply(_) => {
                message = Some(self.message(plan)?);
                "Replies to the member.".to_owned()
            }
            Action::SendMessage(_) => {
                let channel = self.id(plan, "channel")?;
                message = Some(self.message(plan)?);
                format!("Sends a message to channel {channel}.")
            }
            Action::Fail(_) => {
                message = Some(self.message(plan)?);
                "Replies with an error and stops.".to_owned()
            }
            Action::Stop(_) => "Stops the command.".to_owned(),
            Action::SetVariable(step) => {
                let value = self.evaluate(&plan.expressions["value"])?;
                let detail = format!("Sets vars.{} to {}.", step.name, json_text(&value));
                self.values.insert(format!("vars.{}", step.name), value);
                detail
            }
            Action::If(_) => {
                let is_true = is_truthy(&self.evaluate(&plan.expressions["condition"])?);
                let (runs, name) = if is_true {
                    ("true, so Then runs", "then")
                } else {
                    ("false, so Otherwise runs", "else")
                };
                self.log(plan, path, depth, format!("The condition is {runs}."), None);
                let branch = &plan.branches[usize::from(!is_true)];

                return self.steps(branch, &format!("{path}.{name}"), depth + 1);
            }
            Action::Switch(step) => {
                let value = self.evaluate(&plan.expressions["value"])?;
                let text = json_text(&value);
                let matching = step
                    .cases
                    .iter()
                    .position(|case| case.values.iter().any(|other| json_text(other) == text));
                let (detail, branch, name) = match matching {
                    Some(index) => (
                        format!("{text} matches case {}.", index + 1),
                        index,
                        format!("cases.{index}.steps"),
                    ),
                    None => (
                        format!("{text} matches no case, so Otherwise runs."),
                        step.cases.len(),
                        "default".to_owned(),
                    ),
                };

                self.log(plan, path, depth, detail, None);
                let branch = &plan.branches[branch];

                return self.steps(branch, &format!("{path}.{name}"), depth + 1);
            }
            Action::GetMember(_) => format!(
                "Looks up member {}; the test uses example details.",
                self.id(plan, "user")?
            ),
            Action::GetInfractions(_) => format!(
                "Reads infractions of {}; the test uses one example infraction.",
                self.id(plan, "user")?
            ),
            Action::Punish(step) => {
                let user = self.id(plan, "user")?;
                let reason = match self.text(plan, "reason")? {
                    reason if reason.is_empty() => String::new(),
                    reason => format!(" for \"{reason}\""),
                };
                let action = format!("{:?}", step.action).to_lowercase();
                format!("Would {action} {user}{reason}.")
            }
            Action::AddRoles(step) => format!(
                "Would give {} role(s) to {}.",
                step.roles.len(),
                self.id(plan, "user")?
            ),
            Action::RemoveRoles(step) => format!(
                "Would remove {} role(s) from {}.",
                step.roles.len(),
                self.id(plan, "user")?
            ),
            Action::DirectMessage(_) => {
                let user = self.id(plan, "user")?;
                message = Some(self.message(plan)?);
                format!("Would message {user} directly.")
            }
            Action::EditMessage(_) => {
                let id = self.id(plan, "message")?;
                message = Some(self.message(plan)?);
                format!("Would edit message {id}.")
            }
            Action::ManageMessage(step) => {
                let action = format!("{:?}", step.action).to_lowercase();
                format!("Would {action} message {}.", self.id(plan, "message")?)
            }
            Action::UpdateInfraction(_) => {
                format!("Would update infraction {}.", self.id(plan, "infraction")?)
            }
            Action::DeleteInfraction(_) => {
                format!("Would delete infraction {}.", self.id(plan, "infraction")?)
            }
            Action::SetNickname(_) => {
                let nickname = self.text(plan, "nickname")?;
                let user = self.id(plan, "user")?;
                if nickname.is_empty() {
                    format!("Would reset the nickname of {user}.")
                } else {
                    format!("Would rename {user} to \"{nickname}\".")
                }
            }
            Action::Timeout(_) => {
                let duration = self.text(plan, "duration")?;
                let user = self.id(plan, "user")?;
                if duration.is_empty() {
                    format!("Would end the timeout of {user}.")
                } else {
                    format!("Would time out {user} for {duration}.")
                }
            }
            Action::Wait(step) => {
                let seconds = format_number(step.delay_ms as f64 / 1_000.0);
                format!("Waits {seconds} seconds.")
            }
            Action::Lookup(step) => self.lookup(plan, step)?,
            Action::Remember(step) => {
                let value = json_text(&self.evaluate(&plan.expressions["value"])?);
                let key = self.text(plan, "key")?;
                match step.operation {
                    StoreOperation::Add => format!("Would add {value} to \"{key}\"."),
                    StoreOperation::Set => format!("Would store {value} as \"{key}\"."),
                }
            }
            Action::Recall(_) => {
                let key = self.text(plan, "key")?;
                self.set_results(plan, [("found", json!(false)), ("value", Value::Null)]);
                format!("Reads \"{key}\"; nothing is stored during a test.")
            }
            Action::Forget(_) => {
                format!("Would remove the stored \"{}\".", self.text(plan, "key")?)
            }
            Action::Leaderboard(_) => format!(
                "Ranks members by \"{}\". A test uses an example ranking.",
                self.text(plan, "key")?
            ),
            Action::Prompt(prompt) => return self.prompt(plan, prompt, path, depth),
            Action::Schedule(step) => {
                let delay = &step.delay;
                let detail =
                    format!("Runs these steps after {delay}, while the command continues now.");
                self.log(plan, path, depth, detail, None);
                self.steps(&plan.branches[0], &format!("{path}.steps"), depth + 1)?;
                return Ok(Flow::Continue);
            }
            Action::Repeat(step) => {
                let mut turns = 0;
                while turns < step.limit
                    && is_truthy(&self.evaluate(&plan.expressions["condition"])?)
                {
                    let steps = format!("{path}.steps");
                    if self.steps(&plan.branches[0], &steps, depth + 1)? == Flow::Stop {
                        return Ok(Flow::Stop);
                    }
                    turns += 1;
                }

                format!("Repeated {turns} time(s).")
            }
            Action::ForEach(step) => {
                let items = match self.values.get(&step.list) {
                    Some(Value::Array(items)) => {
                        items.iter().take(step.limit as usize).cloned().collect()
                    }
                    _ => Vec::new(),
                };

                let detail = format!("Repeats for {} item(s) of {}.", items.len(), step.list);
                self.log(plan, path, depth, detail, None);

                for item in items {
                    let fields = match item {
                        Value::Object(fields) => fields,
                        text => Object::from_iter([("value".to_owned(), text)]),
                    };
                    let name = &step.r#as;
                    let fields = fields.into_iter();
                    self.values
                        .extend(fields.map(|(field, value)| (format!("{name}.{field}"), value)));
                    let steps = format!("{path}.steps");

                    if self.steps(&plan.branches[0], &steps, depth + 1)? == Flow::Stop {
                        return Ok(Flow::Stop);
                    }
                }

                return Ok(Flow::Continue);
            }
        };

        self.log(plan, path, depth, detail, message);

        match &plan.step.action {
            Action::Fail(_) => Err(End(
                Outcome::Failed,
                "A Fail step ended the command.".to_owned(),
            )),
            Action::Stop(_) => Ok(Flow::Stop),
            _ => Ok(Flow::Continue),
        }
    }

    fn lookup(&mut self, plan: &Plan, step: &Lookup) -> Result<String, End> {
        let name = &step.table;
        let input = self.input;
        let table = input.tables.iter().find(|table| table.name == *name);

        let (found, detail) = if step.random {
            let entries = table.map_or(&[][..], |table| &table.entries);
            let index = ((self.outside.random)() * entries.len() as f64) as usize;
            let found = entries.get(index);
            let detail = match found {
                Some(entry) => format!("Picks \"{}\" at random from the {name} table.", entry.key),
                None => format!("The {name} table has no entries to pick from."),
            };
            (found, detail)
        } else {
            let key = self.text(plan, "key")?;
            let found = table.and_then(|table| table.find(&key));
            let detail = match found {
                Some(_) => format!("Finds \"{key}\" in the {name} table."),
                None => format!("\"{key}\" isn't in the {name} table."),
            };
            (found, detail)
        };

        self.set_results(
            plan,
            [
                ("found", json!(found.is_some())),
                ("key", json!(found.map(|entry| &entry.key))),
                ("value", json!(found.map(|entry| &entry.value))),
            ],
        );

        Ok(detail)
    }

    fn prompt(
        &mut self,
        plan: &Plan,
        prompt: &Prompt,
        path: &str,
        depth: usize,
    ) -> Result<Flow, End> {
        let is_menu = prompt.input == PromptInput::Menu;
        let is_many = prompt.presses == Presses::Many;
        let mut labels = Vec::new();
        for (index, choice) in prompt.choices.iter().enumerate() {
            let label = self.text(plan, &format!("choices.{index}.label"))?;
            labels.push(if label.is_empty() {
                choice.label.clone()
            } else {
                label
            });
        }

        let mut disabled = Vec::new();
        for index in 0..prompt.choices.len() {
            let condition = &plan.expressions[&format!("choices.{index}.disabled")];
            disabled.push(!is_menu && is_truthy(&self.evaluate(condition)?));
        }

        // A prompt in a loop shows again every turn, and each time another button can be pressed.
        let shown = self.shown.entry(path.to_owned()).or_default();
        *shown += 1;
        let press_key = format!("{path}#{shown}");
        let wanted = self
            .input
            .presses
            .get(&press_key)
            .copied()
            .unwrap_or(0)
            .min(prompt.choices.len() - 1);

        let chosen = if disabled[wanted] {
            disabled.iter().position(|is_disabled| !is_disabled)
        } else {
            Some(wanted)
        };
        let Some(chosen) = chosen else {
            return Err(End(
                Outcome::Paused,
                "Every button of a prompt is greyed out.".to_owned(),
            ));
        };

        let count = prompt.choices.len();
        let (shows, action) = if is_menu {
            (format!("a menu of {count} option(s)"), "chooses")
        } else {
            (format!("{count} button(s)"), "presses")
        };
        let label = &labels[chosen];
        let detail = if is_many {
            format!("Shows {shows} until it expires. The test {action} \"{label}\" once.")
        } else {
            format!("Shows {shows} and waits. The test {action} \"{label}\".")
        };
        let message = Some(self.message(plan)?);
        self.log(plan, path, depth, detail, message);

        if let Some(entry) = self.entries.last_mut() {
            entry.prompt = Some(TestPrompt {
                choices: labels,
                disabled,
                chosen,
                press_key,
                columns: if is_menu { 1 } else { prompt.columns },
            });
        }

        let choice = &prompt.choices[chosen];
        set_examples(&mut self.values, &plan.step.variables());
        self.set_results(
            plan,
            [
                ("session", json!("test")),
                ("choice", json!(choice.value)),
                ("choices", json!([choice.value])),
                ("choice.label", json!(choice.label)),
            ],
        );

        let steps = format!("{path}.choices.{chosen}.steps");
        let flow = self.steps(&plan.branches[chosen], &steps, depth + 1)?;
        if !is_many {
            return Ok(flow);
        }

        // Each press runs on its own. The command goes on once the prompt expires.
        let expired = "The prompt expires.".to_owned();
        self.log(plan, path, depth, expired, None);

        self.steps(&plan.branches[count], &format!("{path}.expired"), depth + 1)
    }

    fn log(
        &mut self,
        plan: &Plan,
        path: &str,
        depth: usize,
        detail: String,
        message: Option<String>,
    ) {
        self.entries.push(TestEntry {
            path: path.to_owned(),
            depth,
            kind: plan.step.action.kind(),
            detail,
            message,
            prompt: None,
        });
    }

    fn set_results<const N: usize>(&mut self, plan: &Plan, results: [(&str, Value); N]) {
        if let Some(id) = &plan.step.id {
            let results = results.into_iter();
            self.values
                .extend(results.map(|(name, value)| (format!("steps.{id}.{name}"), value)));
        }
    }

    fn evaluate(&mut self, expression: &Expression) -> Result<Value, End> {
        expression
            .evaluate(&self.values, self.outside)
            .map_err(|error| End(Outcome::Errored, error.to_string()))
    }

    fn id(&mut self, plan: &Plan, field: &str) -> Result<String, End> {
        Ok(match self.evaluate(&plan.expressions[field])? {
            Value::Null => "nobody".to_owned(),
            value => to_text(&value),
        })
    }

    /// What the step's message would say.
    fn message(&self, plan: &Plan) -> Result<String, End> {
        let Some(message) = &plan.message else {
            return Ok(String::new());
        };

        let body = match self.render(message)? {
            Rendered::Ready { body, .. } => body,
            Rendered::Skipped(_) => return Ok("(Nothing; the message is empty.)".to_owned()),
            Rendered::Invalid(issue) => return Err(End(Outcome::Errored, issue.message)),
        };

        let text = |value: &Value| value.as_str().unwrap_or_default().to_owned();
        let items = |value: &Value| value.as_array().cloned().unwrap_or_default();
        let filled = |parts: Vec<String>, separator: &str| {
            let parts = parts.into_iter().filter(|part| !part.is_empty());
            parts.collect::<Vec<_>>().join(separator)
        };

        let body = Value::Object(body);
        let mut parts = vec![text(&body["content"])];
        for embed in items(&body["embeds"]) {
            let mut lines = vec![text(&embed["title"]), text(&embed["description"])];
            for field in items(&embed["fields"]) {
                lines.push(format!(
                    "{}: {}",
                    text(&field["name"]),
                    text(&field["value"])
                ));
            }

            parts.push(filled(lines, "\n"));
        }

        Ok(match filled(parts, "\n\n") {
            said if said.is_empty() => "(A message without text.)".to_owned(),
            said => said,
        })
    }

    /// Fills in a field that has variables in it.
    fn text(&self, plan: &Plan, field: &str) -> Result<String, End> {
        Ok(match self.render(&plan.texts[field])? {
            Rendered::Ready { body, .. } => {
                let content = body.get("content").and_then(Value::as_str);
                trim(content.unwrap_or_default()).to_owned()
            }
            _ => String::new(),
        })
    }

    fn render(&self, template: &Compiled) -> Result<Rendered, End> {
        let mut values = Object::new();
        for (name, definition) in template.variables() {
            let value = self.values.get(name).cloned();
            let missing = match definition.kind {
                VariableType::Collection => json!([]),
                _ => Value::Null,
            };
            values.insert(name.clone(), value.unwrap_or(missing));
        }

        template.render(&values).map_err(|error| {
            let response = format!("custom_commands.{}", self.name);
            End(Outcome::Errored, format!("Response \"{response}\" {error}"))
        })
    }
}
