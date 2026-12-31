//! Checks a command's steps against the variables each can use, and gets them ready to run.

use std::collections::{HashMap, HashSet};
use std::sync::Arc;

use indexmap::{IndexMap, IndexSet};
use repaint_responses::{
    Compiled, Format, Kind, Object, TemplateError, VariableDefinition, VariableGroup, VariableType,
    Variables, compile,
};
use repaint_text::trim;
use serde_json::{Value, json};

use super::steps::{
    Action, Allowed, ForEach, Presses, Prompt, PromptInput, Punishment, SetVariable, Step, Steps,
    StoreOperation, Switch,
};
use super::variables::{argument_variables, base_variables, item_variables};
use super::{Argument, ArgumentType, CustomCommand, MAX_DEPTH, MAX_STEPS, Message, MessageKind};
use crate::actions::at;
use crate::expressions::{Base, Expression, Type};
use crate::revision::json_text;
use crate::rules::{Issue, Issues, PathPart};
use crate::variables::{or_empty, text_list_variable, variable};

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

/// Joins a path with dots, such as `steps.0.then.1`.
fn join(path: &[PathPart]) -> String {
    let parts = path.iter().map(|part| match part {
        PathPart::Index(index) => index.to_string(),
        PathPart::Key(key) => key.clone(),
    });
    parts.collect::<Vec<_>>().join(".")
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
