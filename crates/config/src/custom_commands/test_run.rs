//! Runs a command against examples without touching Discord, so that whoever builds it can see what
//! it would do.

use std::collections::HashMap;

use repaint_responses::{Compiled, Object, Rendered, VariableGroup, VariableType};
use repaint_text::{format_number, parse_duration, parse_number, trim};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use super::plan::Plan;
use super::steps::{Action, Lookup, Presses, Prompt, PromptInput, StoreOperation};
use super::variables::{argument_variables, base_variables};
use super::{ArgumentType, CustomCommand, Table};
use crate::expressions::{Expression, Outside, is_truthy, to_text};
use crate::revision::json_text;
use crate::rules::json_number;

/// The most steps a test runs.
const MAX_STEPS: usize = 250;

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
            if self.steps > MAX_STEPS {
                return Err(End(
                    Outcome::Errored,
                    format!("The command ran more than {MAX_STEPS} steps."),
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
        let wanted = self.input.presses.get(&press_key).copied().unwrap_or(0);
        let wanted = wanted.min(prompt.choices.len() - 1);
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
