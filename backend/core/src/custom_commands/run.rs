//! Goes through a command's steps.

use std::{collections::HashMap, sync::Arc, time::Duration};

use futures_util::future::BoxFuture;
use jiff::Timestamp;
use repaint_config::{
    custom_commands::{Action, ForEach, MessageKind, Plan, Repeat},
    expressions::{Outside, is_truthy, to_text},
};
use repaint_database::tables::CustomCommandRunStatus as Status;
use repaint_responses::{Compiled, Kind, Object, Rendered, VariableType};
use serde_json::{Value, json};
use tokio::time::Instant;
use twilight_model::id::Id;

use super::{CustomCommand, queries};
use crate::{
    app::App,
    cache::{channel::Channel, member::Member},
    handling::{Failure, Place, Replier},
    settings::{GuildSettings, common},
    text::cut,
    variables::{member_variables, object},
};

const MAX_STEPS: i32 = 250;

/// How often a run can change something in Discord.
const MAX_ACTIONS: i32 = 10;

const MAX_MESSAGES: i32 = 5;

/// How long a run can take, besides its waits.
const MAX_TIME: Duration = Duration::from_secs(15);

/// The longest note a run keeps on why it ended.
const MAX_REASON: usize = 500;

/// Everything a run begins with.
pub struct Start<'a> {
    pub app: &'a Arc<App>,
    pub settings: &'a Arc<GuildSettings>,
    pub command: &'a Arc<CustomCommand>,
    /// Who the steps act for.
    pub executor: Arc<Member>,
    pub channel: Arc<Channel>,
    pub replier: &'a Replier,
    pub values: Object,
    /// Which turn each loop is on, by its path.
    pub loops: HashMap<String, i64>,
    pub entry: Entry,
}

/// Where a run begins.
pub enum Entry {
    Start,
    /// What was chosen in a prompt.
    Pressed {
        prompt: String,
        choices: Vec<usize>,
        /// The list of steps the command goes on in afterwards. None while others can press too.
        root: Option<String>,
    },
    /// The steps of a schedule, by its path.
    Scheduled(String),
    /// The steps for when nobody can answer a prompt anymore.
    Expired {
        prompt: String,
        /// The list of steps the command goes on in afterwards.
        root: Option<String>,
    },
}

impl Entry {
    /// The list of steps the run ends with.
    pub fn root(&self) -> String {
        match self {
            Self::Start => "steps".to_owned(),
            Self::Scheduled(schedule) => format!("{schedule}.steps"),
            Self::Pressed {
                root: Some(root), ..
            }
            | Self::Expired {
                root: Some(root), ..
            } => root.clone(),
            Self::Pressed {
                prompt, choices, ..
            } => {
                let first = choices.first().copied().unwrap_or_default();
                format!("{prompt}.choices.{first}.steps")
            }
            Self::Expired { prompt, .. } => format!("{prompt}.expired"),
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Flow {
    Continue,
    Stop,
}

/// Why a run ended early.
pub enum End {
    /// With what the server's staff can read about it.
    Ended(Status, String),
    /// Something nobody planned for.
    Failed(Failure),
}

impl<Error: Into<Failure>> From<Error> for End {
    fn from(error: Error) -> Self {
        Self::Failed(error.into())
    }
}

impl End {
    pub fn errored(message: impl Into<String>) -> Self {
        Self::Ended(Status::Errored, message.into())
    }

    fn missing(what: &str) -> Self {
        Self::Failed(Failure::Other(format!("the command has no {what}")))
    }
}

pub struct Run<'a> {
    pub start: Start<'a>,
    pub values: Object,
    /// The step it's at.
    path: String,
    steps: i32,
    actions: i32,
    messages: i32,
    deadline: Instant,
    waited: Duration,
}

impl Start<'_> {
    pub async fn run(self) {
        let started = Instant::now();
        let mut run = Run::new(self);
        let (status, reason) = match run.begin().await {
            Ok(()) => (Status::Completed, None),
            Err(End::Ended(status, reason)) => (status, Some(reason)),
            Err(End::Failed(failure)) => {
                let start = &run.start;
                let place = Place {
                    guild_id: Some(start.settings.id),
                    channel_id: Some(start.channel.id),
                    command: Some(start.command.name()),
                    ..Place::default()
                };
                let operation = "A custom command failed unexpectedly.";
                start.app.report(&failure, operation, place);
                let reason = "Something went wrong while running a step.".to_owned();
                (Status::Errored, Some(reason))
            }
        };
        if let Some(reason) = reason.as_ref().filter(|_| status == Status::Errored) {
            run.tell_failure(reason).await;
        }
        run.start.finish().await;

        let path = (status != Status::Completed).then_some(run.path.as_str());
        let took = started.elapsed().saturating_sub(run.waited);
        let took = i32::try_from(took.as_millis()).unwrap_or(i32::MAX);
        run.start
            .record(status, reason.as_deref(), path, run.steps, took);
    }

    /// Says that it's done, where Discord still waits for an answer.
    pub async fn finish(&self) {
        let done = || {
            let variables = self
                .command
                .variables(self.app, self.settings, &self.executor);
            let done = self
                .command
                .message(self.settings, MessageKind::Done, variables, None);
            done.ok().and_then(|reply| reply.message)
        };
        self.replier.finish(done).await;
    }

    /// Notes how it went, for the dashboard.
    ///
    /// # Arguments
    ///
    /// * `path` - The step it ended at.
    pub fn record(
        &self,
        status: Status,
        reason: Option<&str>,
        path: Option<&str>,
        steps: i32,
        milliseconds: i32,
    ) {
        let run = queries::NewRun {
            guild_id: self.settings.id,
            command: self.command.name().to_owned(),
            executor_id: self.executor.id(),
            executor_name: self.executor.user.username.to_string(),
            channel_id: self.channel.id,
            status,
            message: reason.map(|reason| cut(reason, MAX_REASON)),
            step_path: path.map(str::to_owned),
            steps,
            milliseconds,
        };
        let app = Arc::clone(self.app);
        self.app.tasks.spawn(async move {
            let (guild_id, command) = (run.guild_id, run.command.clone());
            let saved = async {
                let mut connection = app.database.get().await?;
                queries::save_run(&mut connection, run).await?;
                Ok::<_, Failure>(())
            };
            if let Err(failure) = saved.await {
                let place = Place {
                    command: Some(&command),
                    ..Place::server(guild_id)
                };
                app.report(&failure, "Could not record a custom command run.", place);
            }
        });
    }
}

impl<'a> Run<'a> {
    fn new(mut start: Start<'a>) -> Self {
        let (app, settings) = (start.app, start.settings);
        let name = start.command.name();
        let id = start.channel.id;
        // Expressions read about the server and Repaint directly, not only through messages.
        let key = format!("custom_commands.{name}");
        let mut values = common::describe(&app.cache, settings.id, &key);
        let executor = member_variables("executor", &app.cache, settings.id, &start.executor);
        values.extend(executor);
        let channel_name = match start.channel.name.as_deref() {
            Some(name) => name.to_owned(),
            None => id.to_string(),
        };
        values.extend(object!({
            "command_name": name,
            "channel_id": id,
            "channel_name": channel_name,
            "channel_mention": format!("<#{id}>"),
        }));
        values.append(&mut start.values);
        Self {
            start,
            values,
            path: "steps".to_owned(),
            steps: 0,
            actions: 0,
            messages: 0,
            deadline: Instant::now() + MAX_TIME,
            waited: Duration::ZERO,
        }
    }

    async fn begin(&mut self) -> Result<(), End> {
        match std::mem::replace(&mut self.start.entry, Entry::Start) {
            Entry::Start => {
                self.list("steps".to_owned(), 0).await?;
            }
            Entry::Scheduled(schedule) => {
                let list = format!("{schedule}.steps");
                self.start.entry = Entry::Scheduled(schedule);
                self.list(list, 0).await?;
            }
            Entry::Expired { prompt, root } => {
                self.start.entry = Entry::Expired {
                    prompt: prompt.clone(),
                    root: root.clone(),
                };
                let flow = self.list(format!("{prompt}.expired"), 0).await?;
                if let Some(root) = root.filter(|_| flow == Flow::Continue) {
                    self.go_on_after(prompt, &root).await?;
                }
            }
            Entry::Pressed {
                prompt,
                choices,
                root,
            } => {
                self.start.entry = Entry::Pressed {
                    prompt: prompt.clone(),
                    choices: choices.clone(),
                    root: root.clone(),
                };
                for choice in choices {
                    let list = format!("{prompt}.choices.{choice}.steps");
                    if self.list(list, 0).await? == Flow::Stop {
                        return Ok(());
                    }
                }
                if let Some(root) = root {
                    self.go_on_after(prompt, &root).await?;
                }
            }
        }
        Ok(())
    }

    /// Runs the list of steps at a path.
    async fn list(&mut self, path: String, from: usize) -> Result<Flow, End> {
        let command: &'a CustomCommand = self.start.command;
        let steps = command.list(&path);
        let steps = steps.ok_or_else(|| End::missing("steps there"))?;
        self.run_steps(steps, path, from).await
    }

    pub(super) fn run_steps<'r>(
        &'r mut self,
        steps: &'a [Plan],
        path: String,
        from: usize,
    ) -> BoxFuture<'r, Result<Flow, End>>
    where
        'a: 'r,
    {
        Box::pin(async move {
            for (index, step) in steps.iter().enumerate().skip(from) {
                let own = format!("{path}.{index}");
                self.path.clone_from(&own);
                self.check_limits()?;
                self.steps += 1;
                if self.step(step, &own).await? == Flow::Stop {
                    return Ok(Flow::Stop);
                }
            }
            Ok(Flow::Continue)
        })
    }

    /// Runs what comes after a step: the rest of its list, then what's after the step that list
    /// is in, up to the end of `root`.
    async fn go_on_after(&mut self, step: String, root: &str) -> Result<(), End> {
        let mut path = step;
        loop {
            let place = path.rsplit_once('.');
            let place = place.and_then(|(list, index)| Some((list, index.parse::<usize>().ok()?)));
            let (list, index) = place.ok_or_else(|| End::missing("step there"))?;
            if self.list(list.to_owned(), index + 1).await? == Flow::Stop || list == root {
                return Ok(());
            }
            let Some((owner, is_branch)) = owner(list) else {
                return Ok(());
            };
            // A loop has turns left before the command goes on after it.
            let is_loop = !is_branch && list.ends_with(".steps");
            let owner = owner.to_owned();
            if is_loop && self.go_on_looping(&owner).await? == Flow::Stop {
                return Ok(());
            }
            path = owner;
        }
    }

    async fn go_on_looping(&mut self, path: &str) -> Result<Flow, End> {
        let command: &'a CustomCommand = self.start.command;
        let plan = command.step(path);
        let plan = plan.ok_or_else(|| End::missing("step there"))?;
        let next = self.start.loops.get(path).copied().unwrap_or_default() + 1;
        match &plan.step.action {
            Action::ForEach(step) => self.for_each(plan, step, path, next).await,
            Action::Repeat(step) => self.repeat(plan, step, path, next).await,
            _ => Ok(Flow::Continue),
        }
    }

    pub(super) async fn for_each(
        &mut self,
        plan: &'a Plan,
        step: &ForEach,
        path: &str,
        from: i64,
    ) -> Result<Flow, End> {
        let Some(Value::Array(items)) = self.values.get(&step.list) else {
            return Ok(Flow::Continue);
        };
        let count = usize::try_from(step.limit).unwrap_or_default();
        let from = usize::try_from(from).unwrap_or_default();
        let items: Vec<_> = items.iter().take(count).cloned().collect();
        for (index, item) in items.into_iter().enumerate().skip(from) {
            // A prompt inside saves this, so its answer goes on with the right item.
            self.start.loops.insert(path.to_owned(), index as i64);
            let fields = match item {
                Value::Object(fields) => fields,
                text => Object::from_iter([("value".to_owned(), text)]),
            };
            let name = &step.r#as;
            let fields = fields.into_iter();
            self.values
                .extend(fields.map(|(field, value)| (format!("{name}.{field}"), value)));
            if self.branch(plan, 0, format!("{path}.steps")).await? == Flow::Stop {
                return Ok(Flow::Stop);
            }
        }
        Ok(Flow::Continue)
    }

    pub(super) async fn repeat(
        &mut self,
        plan: &'a Plan,
        step: &Repeat,
        path: &str,
        from: i64,
    ) -> Result<Flow, End> {
        for turn in from..step.limit {
            self.check_limits()?;
            if !is_truthy(&self.evaluate(plan, "condition")?) {
                break;
            }
            self.start.loops.insert(path.to_owned(), turn);
            if self.branch(plan, 0, format!("{path}.steps")).await? == Flow::Stop {
                return Ok(Flow::Stop);
            }
        }
        Ok(Flow::Continue)
    }

    /// Runs one of the lists of steps inside a step.
    pub(super) async fn branch(
        &mut self,
        plan: &'a Plan,
        index: usize,
        path: String,
    ) -> Result<Flow, End> {
        let steps = plan.branches.get(index);
        let steps = steps.ok_or_else(|| End::missing("steps there"))?;
        self.run_steps(steps, path, 0).await
    }

    /// Tells whoever used the command that it failed.
    pub(super) async fn tell_failure(&self, reason: &str) {
        let start = &self.start;
        let mut variables = start
            .command
            .variables(start.app, start.settings, &start.executor);
        variables.extend(object!({ "failure_reason": reason }));
        let reply = start
            .command
            .message(start.settings, MessageKind::Failed, variables, None);
        if let Ok(Some(message)) = reply.map(|reply| reply.message) {
            // It's noted either way, and there's nowhere else to say it.
            let _ = start.replier.answer(message, Some(true), Kind::Error).await;
        }
    }

    fn check_limits(&self) -> Result<(), End> {
        if self.steps >= MAX_STEPS {
            return Err(End::errored(format!(
                "The command ran more than {MAX_STEPS} steps."
            )));
        }
        if Instant::now() > self.deadline {
            return Err(End::errored("The command took too long."));
        }
        Ok(())
    }

    pub(super) fn count_action(&mut self) -> Result<(), End> {
        self.actions += 1;
        if self.actions > MAX_ACTIONS {
            return Err(End::errored(format!(
                "The command performed more than {MAX_ACTIONS} actions."
            )));
        }
        Ok(())
    }

    pub(super) fn count_message(&mut self) -> Result<(), End> {
        self.messages += 1;
        if self.messages > MAX_MESSAGES {
            return Err(End::errored(format!(
                "The command sent more than {MAX_MESSAGES} messages."
            )));
        }
        Ok(())
    }

    /// Waits without using up the run's time.
    pub(super) async fn wait(&mut self, time: Duration) {
        tokio::time::sleep(time).await;
        self.waited += time;
        self.deadline += time;
    }

    /// Saves a step's results for later steps, which find them under its name.
    pub(super) fn set<const N: usize>(&mut self, plan: &Plan, results: [(&str, Value); N]) {
        if let Some(id) = &plan.step.id {
            let results = results.into_iter();
            self.values
                .extend(results.map(|(name, value)| (format!("steps.{id}.{name}"), value)));
        }
    }

    pub(super) fn evaluate(&self, plan: &Plan, field: &str) -> Result<Value, End> {
        let expression = plan.expressions.get(field);
        let expression = expression.ok_or_else(|| End::missing(field))?;
        let mut outside = Outside {
            now: Timestamp::now().as_second(),
            random: &mut random,
        };
        expression
            .evaluate(&self.values, &mut outside)
            .map_err(|error| End::errored(error.to_string()))
    }

    /// Reads the ID an expression gives, or none when it isn't one.
    pub(super) fn optional_id<Kind>(
        &self,
        plan: &Plan,
        field: &str,
    ) -> Result<(Option<Id<Kind>>, Value), End> {
        let value = self.evaluate(plan, field)?;
        let text = value.as_str().unwrap_or_default();
        let is_id =
            (17..=20).contains(&text.len()) && text.bytes().all(|byte| byte.is_ascii_digit());
        let id = text.parse().ok().filter(|_| is_id);
        Ok((id, value))
    }

    /// Reads the ID an expression gives.
    ///
    /// # Arguments
    ///
    /// * `noun` - What it's the ID of, for when it isn't one.
    pub(super) fn id<Kind>(&self, plan: &Plan, field: &str, noun: &str) -> Result<Id<Kind>, End> {
        let (id, value) = self.optional_id(plan, field)?;
        id.ok_or_else(|| not_an_id(&value, noun))
    }

    /// Reads the ID of an infraction.
    pub(super) fn record_id(&self, plan: &Plan) -> Result<i32, End> {
        let value = self.evaluate(plan, "infraction")?;
        let id = value.is_number().then(|| to_text(&value));
        let id = id.and_then(|id| repaint_database::parse_record_id(&id));
        id.ok_or_else(|| not_an_id(&value, "infraction"))
    }

    /// Fills in a step's text.
    pub(super) fn text(&self, plan: &Plan, field: &str) -> Result<String, End> {
        let text = plan.texts.get(field).ok_or_else(|| End::missing(field))?;
        let body = self.render(text)?;
        let content = body.as_ref().and_then(|body| body.get("content")?.as_str());
        Ok(repaint_text::trim(content.unwrap_or_default()).to_owned())
    }

    /// Fills in a step's message, or gets none when nothing is left of it.
    pub(super) fn message(&self, plan: &Plan) -> Result<Option<Object>, End> {
        let message = plan.message.as_ref();
        self.render(message.ok_or_else(|| End::missing("message"))?)
    }

    fn render(&self, message: &Compiled) -> Result<Option<Object>, End> {
        let mut variables = Object::new();
        for (name, definition) in message.variables() {
            // A step that didn't run left nothing.
            let missing = match definition.kind {
                VariableType::Collection => json!([]),
                _ => Value::Null,
            };
            let value = self.values.get(name).cloned();
            variables.insert(name.clone(), value.unwrap_or(missing));
        }
        let key = format!("custom_commands.{}", self.start.command.name());
        let settings = self.start.settings;
        match settings.render_custom(message, &key, variables)? {
            Rendered::Ready { body, .. } => Ok(Some(body)),
            Rendered::Skipped(_) => Ok(None),
            Rendered::Invalid(issue) => Err(End::errored(issue.message)),
        }
    }
}

fn not_an_id(value: &Value, noun: &str) -> End {
    End::errored(if value.is_null() {
        format!("No {noun} was given.")
    } else {
        format!("\"{}\" isn't a {noun} ID.", to_text(value))
    })
}

/// Gets the path of the step a list is in, and whether the list is one of several choices.
fn owner(list: &str) -> Option<(&str, bool)> {
    let (rest, last) = list.rsplit_once('.')?;
    if last == "steps"
        && let Some((branches, number)) = rest.rsplit_once('.')
        && number.parse::<usize>().is_ok()
    {
        let step = branches.strip_suffix(".cases");
        if let Some(step) = step.or_else(|| branches.strip_suffix(".choices")) {
            return Some((step, true));
        }
    }
    let is_list = ["then", "else", "default", "steps", "expired"].contains(&last);
    is_list.then_some((rest, false))
}

impl CustomCommand {
    /// Gets the list of steps at a path, such as `steps.0.then`.
    fn list(&self, path: &str) -> Option<&[Plan]> {
        let mut parts = path.split('.').skip(1);
        let mut list = self.plan.as_slice();
        while let Some(index) = parts.next() {
            let branches = &list.get(index.parse::<usize>().ok()?)?.branches;
            let branch = match parts.next()? {
                "then" | "steps" => 0,
                "else" => 1,
                "cases" | "choices" => {
                    let branch = parts.next()?.parse().ok()?;
                    parts.next()?;
                    branch
                }
                "default" | "expired" => branches.len().checked_sub(1)?,
                _ => return None,
            };
            list = branches.get(branch)?;
        }
        Some(list)
    }

    pub(super) fn step(&self, path: &str) -> Option<&Plan> {
        let (list, index) = path.rsplit_once('.')?;
        self.list(list)?.get(index.parse::<usize>().ok()?)
    }
}

/// Gives a number from 0 up to but not including 1.
pub(super) fn random() -> f64 {
    let mut bytes = [0; 8];
    // Without the system's randomness this is always 0, which is still allowed.
    let _ = getrandom::fill(&mut bytes);
    (u64::from_ne_bytes(bytes) >> 11) as f64 / (1_u64 << 53) as f64
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_what_a_list_is_in() {
        assert_eq!(owner("steps"), None);
        assert_eq!(owner("steps.0.then"), Some(("steps.0", false)));
        assert_eq!(owner("steps.0.steps"), Some(("steps.0", false)));
        assert_eq!(owner("steps.2.choices.1.steps"), Some(("steps.2", true)));
        assert_eq!(owner("steps.2.cases.0.steps"), Some(("steps.2", true)));
        assert_eq!(owner("steps.2.expired"), Some(("steps.2", false)));
        assert_eq!(
            owner("steps.2.default.0.steps"),
            Some(("steps.2.default.0", false))
        );
    }

    #[test]
    fn picks_numbers_below_one() {
        assert!((0..1_000).all(|_| (0.0..1.0).contains(&random())));
    }
}
