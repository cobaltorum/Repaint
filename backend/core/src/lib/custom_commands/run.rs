//! Goes through a command's steps.

use std::{collections::HashMap, sync::Arc, time::Duration};

use futures_util::future::BoxFuture;
use jiff::Timestamp;
use repaint_config::{
    MAX_MUTE_DURATION, MIN_MUTE_DURATION,
    custom_commands::{
        Action, ChangeMemberRoles, DeleteInfraction, ForEach, GetInfractions, Lookup,
        ManageMessage, MessageChange, MessageKind, OnError, Plan, Punish,
        Punishment as PunishmentKind, Repeat, Reply, Schedule, Switch,
    },
    expressions::{Outside, is_truthy, to_text},
};
use repaint_database::tables::{
    AuditActorType, CustomCommandRunStatus as Status, CustomCommandSessionKind, InfractionAction,
};
use repaint_responses::{Compiled, Kind, Object, Rendered, VariableType};
use repaint_text::{is_permanent, parse_duration};
use serde_json::{Value, json};
use tokio::time::Instant;
use twilight_model::id::Id;

use super::{CustomCommand, described, queries};
use crate::{
    app::App,
    lib::{
        actions::RoleChange,
        audit_log::{Action as AuditAction, Actor, Event},
        cache::{Channel, Member},
        handling::{Failure, Place, Replier},
        infractions::{
            Infraction, Person, Punishment, Undone, infraction_variables, timeout_until, until,
        },
        settings::{self, GuildSettings},
        utils::{ChannelId, MessageId, UserId, cut},
        variables::{member_variables, object, with_prefix},
    },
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
            let guild_id = run.guild_id;
            let command = run.command.clone();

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
        let app = start.app;
        let settings = start.settings;
        let name = start.command.name();
        let id = start.channel.id;

        // Expressions read about the server and Repaint directly, not only through messages.
        let key = format!("custom_commands.{name}");
        let mut values = settings::describe_id(&app.cache, settings.id, &key);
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
        let steps = command
            .list(&path)
            .ok_or_else(|| End::missing("steps there"))?;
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
            let place = path
                .rsplit_once('.')
                .and_then(|(list, index)| Some((list, index.parse::<usize>().ok()?)));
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
        let plan = command
            .step(path)
            .ok_or_else(|| End::missing("step there"))?;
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
        let steps = plan
            .branches
            .get(index)
            .ok_or_else(|| End::missing("steps there"))?;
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
        let expression = plan
            .expressions
            .get(field)
            .ok_or_else(|| End::missing(field))?;
        let mut outside = Outside {
            now: Timestamp::now().as_second(),
            random: &mut random,
        };
        expression
            .evaluate(&self.values, &mut outside)
            .map_err(|error| End::errored(error.to_string()))
    }

    /// Reads the ID an expression gives, or none when it isn't one.
    pub(super) fn optional_id<Marker>(
        &self,
        plan: &Plan,
        field: &str,
    ) -> Result<(Option<Id<Marker>>, Value), End> {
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
    pub(super) fn id<Marker>(
        &self,
        plan: &Plan,
        field: &str,
        noun: &str,
    ) -> Result<Id<Marker>, End> {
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
pub fn random() -> f64 {
    let mut bytes = [0; 8];
    // Without the system's randomness this is always 0, which is still allowed.
    let _ = getrandom::fill(&mut bytes);
    (u64::from_ne_bytes(bytes) >> 11) as f64 / (1_u64 << 53) as f64
}

// What each kind of step does.

const NOT_HERE: &str = "That member isn't in this server.";
const NO_INFRACTION: &str = "That infraction doesn't exist in this server.";

/// How something a step did in Discord went.
#[derive(Default)]
struct Done {
    /// Why it didn't work.
    error: Option<String>,
    infraction: Option<Infraction>,
    message_id: Option<MessageId>,
}

impl Done {
    fn error(message: &str) -> Self {
        Self {
            error: Some(message.to_owned()),
            ..Self::default()
        }
    }
}

impl<'a> Run<'a> {
    pub(super) async fn step(&mut self, plan: &'a Plan, path: &str) -> Result<Flow, End> {
        match &plan.step.action {
            Action::Reply(step) => self.reply(plan, step).await?,
            Action::Fail(_) => {
                if let Some(body) = self.message(plan)? {
                    self.count_message()?;
                    let replier = self.start.replier;
                    replier.answer_with(body, None, Kind::Error).await?;
                }
                let why = "A Fail step ended the command.".to_owned();
                return Err(End::Ended(Status::Failed, why));
            }
            Action::Stop(_) => return Ok(Flow::Stop),
            Action::SendMessage(_) => self.send_message(plan).await?,
            Action::SetVariable(step) => {
                let value = self.evaluate(plan, "value")?;
                self.values.insert(format!("vars.{}", step.name), value);
            }
            Action::If(_) => {
                let is_true = is_truthy(&self.evaluate(plan, "condition")?);
                let name = if is_true { "then" } else { "else" };
                let path = format!("{path}.{name}");
                return self.branch(plan, usize::from(!is_true), path).await;
            }
            Action::Switch(step) => return self.switch(plan, step, path).await,
            Action::GetMember(_) => self.get_member(plan).await?,
            Action::GetInfractions(step) => self.get_infractions(plan, step).await?,
            Action::Punish(step) => self.punish(plan, step).await?,
            Action::AddRoles(step) => self.change_roles(plan, step, RoleChange::Add).await?,
            Action::RemoveRoles(step) => self.change_roles(plan, step, RoleChange::Remove).await?,
            Action::Wait(step) => {
                let time = u64::try_from(step.delay_ms).unwrap_or_default();
                self.wait(Duration::from_millis(time)).await;
            }
            Action::Prompt(step) => return self.prompt(plan, step, path).await,
            Action::Schedule(step) => self.schedule(step, path).await?,
            Action::ForEach(step) => return self.for_each(plan, step, path, 0).await,
            Action::Repeat(step) => return self.repeat(plan, step, path, 0).await,
            Action::Leaderboard(step) => self.rank(plan, step).await?,
            Action::Lookup(step) => self.look_up(plan, step)?,
            Action::Remember(step) => self.remember(plan, step).await?,
            Action::Recall(step) => self.recall(plan, step).await?,
            Action::Forget(step) => self.forget(plan, step).await?,
            Action::DirectMessage(step) => self.act(plan, step.on_error).await?,
            Action::ManageMessage(step) => self.act(plan, step.on_error).await?,
            Action::EditMessage(step) => self.act(plan, step.on_error).await?,
            Action::SetNickname(step) => self.act(plan, step.on_error).await?,
            Action::Timeout(step) => self.act(plan, step.on_error).await?,
            Action::UpdateInfraction(step) => self.act(plan, step.on_error).await?,
            Action::DeleteInfraction(step) => self.act(plan, step.on_error).await?,
        }

        Ok(Flow::Continue)
    }

    async fn reply(&mut self, plan: &Plan, step: &Reply) -> Result<(), End> {
        let mut id = None;
        if let Some(body) = self.message(plan)? {
            self.count_message()?;
            let replier = self.start.replier;
            let sent = replier.answer_with(body, step.ephemeral, Kind::Normal);
            id = Some(sent.await?);
        }

        self.set(plan, [("message.id", json!(id))]);

        Ok(())
    }

    async fn send_message(&mut self, plan: &Plan) -> Result<(), End> {
        let channel_id: ChannelId = self.id(plan, "channel", "channel")?;
        let mut id = None;
        if let Some(body) = self.message(plan)? {
            self.count_message()?;
            self.count_action()?;
            let discord = &self.start.app.discord;
            let guild_id = self.start.settings.id;
            if discord.channel(guild_id, channel_id).await?.is_none() {
                return Err(End::errored(format!(
                    "The channel {channel_id} isn't in this server."
                )));
            }

            let sent = discord
                .create_message(channel_id, &body, &[])
                .await
                .map_err(|_| {
                    End::errored(format!(
                        "Repaint couldn't send a message in <#{channel_id}>. \
                     Check its permissions there."
                    ))
                })?;

            id = Some(sent.id);
        }

        self.set(plan, [("message.id", json!(id))]);

        Ok(())
    }

    async fn switch(&mut self, plan: &'a Plan, step: &Switch, path: &str) -> Result<Flow, End> {
        let value = self.evaluate(plan, "value")?;
        let is_same = |other: &Value| match (value.as_f64(), other.as_f64()) {
            // 1 and 1.0 are the same number.
            (Some(value), Some(other)) => value == other,
            _ => value == *other,
        };
        let mut cases = step.cases.iter();

        match cases.position(|case| case.values.iter().any(is_same)) {
            Some(index) => {
                let path = format!("{path}.cases.{index}.steps");
                self.branch(plan, index, path).await
            }
            None => {
                let path = format!("{path}.default");
                self.branch(plan, step.cases.len(), path).await
            }
        }
    }

    async fn get_member(&mut self, plan: &Plan) -> Result<(), End> {
        let (id, _) = self.optional_id(plan, "user")?;
        let app = self.start.app;
        let guild_id = self.start.settings.id;
        let member = match id {
            Some(id) => app.discord.member(guild_id, id).await?,
            None => None,
        };
        self.set(plan, [("found", json!(member.is_some()))]);

        if let (Some(id), Some(member)) = (&plan.step.id, member) {
            let own = member_variables("member", &app.cache, guild_id, &member);
            let own = with_prefix(own, "member_", &format!("steps.{id}.member."));
            self.values.extend(own);
        }

        Ok(())
    }

    async fn get_infractions(&mut self, plan: &Plan, step: &GetInfractions) -> Result<(), End> {
        let user_id: UserId = self.id(plan, "user", "user")?;
        let app = self.start.app;
        let guild_id = self.start.settings.id;
        let actions: Vec<_> = step.actions.iter().copied().map(action).collect();
        let found = app
            .latest_infractions_of(
                guild_id,
                user_id,
                &actions,
                step.include_inactive,
                step.limit,
            )
            .await?;

        let ids = found.iter().map(|infraction| infraction.executor_id);
        let people = app.people(guild_id, ids).await?;
        let entries: Vec<_> = found
            .iter()
            .filter_map(|infraction| {
                let executor = people.get(&infraction.executor_id)?;
                Some(Value::Object(app.list_entry(infraction, executor)))
            })
            .collect();

        self.set(
            plan,
            [
                ("count", json!(found.len())),
                ("infractions", entries.into()),
            ],
        );

        Ok(())
    }

    fn look_up(&mut self, plan: &Plan, step: &Lookup) -> Result<(), End> {
        let settings = self.start.settings;
        let entries = settings.table(&step.table);
        let entry = if step.random {
            entries.get((random() * entries.len() as f64) as usize)
        } else {
            let key = self.text(plan, "key")?.to_lowercase();
            entries.iter().find(|entry| entry.key.to_lowercase() == key)
        };

        self.set(
            plan,
            [
                ("found", json!(entry.is_some())),
                ("key", json!(entry.map(|entry| &entry.key))),
                ("value", json!(entry.map(|entry| &entry.value))),
            ],
        );

        Ok(())
    }

    async fn schedule(&mut self, step: &Schedule, path: &str) -> Result<(), End> {
        let session = self.session(path, step.delay_ms(), None);
        self.save_session(CustomCommandSessionKind::Schedule, session)
            .await
    }

    async fn punish(&mut self, plan: &Plan, step: &Punish) -> Result<(), End> {
        let user_id: UserId = self.id(plan, "user", "user")?;
        let given = |text: String| (!text.is_empty()).then_some(text);
        let reason = given(self.text(plan, "reason")?);
        let expiration = given(self.text(plan, "duration")?);
        self.count_action()?;

        let app = self.start.app;
        let settings = self.start.settings;
        let is_unban = step.action == PunishmentKind::Unban;
        let works_on_anyone = is_unban || step.action == PunishmentKind::Ban;
        let mut target = None;
        if !is_unban {
            let member = app.discord.member(settings.id, user_id).await?;
            target = member.map(Person::Member);
        }

        if target.is_none() && works_on_anyone {
            let user = app.discord.user(user_id).await.ok().flatten();
            target = user.map(Person::User);
        }

        let mut outcome = None;
        if let Some(target) = target {
            let executor = Arc::clone(&self.start.executor);

            // The reason can quote a message, so the audit log names the command and keeps none.
            let actor = Actor {
                is_reason_hidden: true,
                ..self.actor()
            };
            let punishment = Punishment {
                reason,
                expiration: expiration.filter(|_| !is_unban),
                actor: Some(actor),
                ..Punishment::new(action(step.action), target, executor)
            };

            outcome = Some(app.punish(settings, punishment).await?);
        }

        let error = match &outcome {
            Some(outcome) if outcome.infraction.is_some() => None,
            Some(outcome) => Some(described(outcome.reply.message.as_ref())),
            None if works_on_anyone => Some("That user doesn't exist.".to_owned()),
            None => Some(NOT_HERE.to_owned()),
        };

        self.set(
            plan,
            [("ok", json!(error.is_none())), ("error", json!(error))],
        );
        let message = outcome.and_then(|outcome| {
            if let Some(infraction) = &outcome.infraction {
                self.set_infraction(plan, infraction);
            }
            outcome.reply.message
        });

        let Some(error) = error else {
            if let Some(message) = message.filter(|_| step.respond) {
                self.send(message, Kind::Normal).await?;
            }
            return Ok(());
        };
        if step.on_error == OnError::Continue {
            return Ok(());
        }

        match message {
            Some(message) => self.send(message, Kind::Error).await?,
            None => self.tell_failure(&error).await,
        }

        Err(End::Ended(Status::Failed, error))
    }

    /// Sends what one of Repaint's own commands would say.
    async fn send(&mut self, message: Rendered, kind: Kind) -> Result<(), End> {
        if let Rendered::Ready { body, .. } = message {
            self.count_message()?;
            self.start.replier.answer_with(body, None, kind).await?;
        }
        Ok(())
    }

    async fn change_roles(
        &mut self,
        plan: &Plan,
        step: &ChangeMemberRoles,
        change: RoleChange,
    ) -> Result<(), End> {
        let user_id: UserId = self.id(plan, "user", "user")?;
        let app = self.start.app;
        let guild_id = self.start.settings.id;
        let member = app.discord.member(guild_id, user_id).await?;
        self.count_action()?;
        let error = match member {
            None => Some(NOT_HERE.to_owned()),
            Some(member) => {
                let reason = self.audit_reason();
                let changed = app.change_roles(guild_id, &member, change, &step.roles, &reason);
                match changed.await {
                    Ok(_) => None,
                    Err(Failure::Setting(problem)) => Some(problem.title().to_owned()),
                    Err(failure) => return Err(failure.into()),
                }
            }
        };

        self.conclude(plan, step.on_error, error).await
    }

    /// Does something in Discord, where a refusal is a result like any other.
    async fn act(&mut self, plan: &Plan, on_error: OnError) -> Result<(), End> {
        self.count_action()?;
        let action = &plan.step.action;
        let done = match self.try_to_act(plan).await {
            Err(End::Failed(Failure::Discord(_))) => Done::error(match action {
                Action::DirectMessage(_) => {
                    "Repaint couldn't message them. They may not accept direct messages."
                }
                Action::ManageMessage(_) | Action::EditMessage(_) => {
                    "Repaint couldn't change that message. It may not exist, or Repaint lacks \
                     permissions in its channel."
                }
                Action::SetNickname(_) | Action::Timeout(_) => {
                    "Repaint couldn't change that member. Their role may be above Repaint's, or \
                     Repaint lacks permissions."
                }
                _ => "Discord rejected the action.",
            }),
            done => done?,
        };

        if matches!(action, Action::DirectMessage(_)) {
            self.set(plan, [("message.id", json!(done.message_id))]);
        }

        if let Some(infraction) = &done.infraction {
            self.set_infraction(plan, infraction);
        }

        self.conclude(plan, on_error, done.error).await
    }

    async fn try_to_act(&mut self, plan: &Plan) -> Result<Done, End> {
        let app = self.start.app;
        let guild_id = self.start.settings.id;
        let discord = &app.discord;
        let reason = self.audit_reason();
        let reason = Some(reason.as_str());
        match &plan.step.action {
            Action::DirectMessage(_) => {
                let Some(body) = self.message(plan)? else {
                    return Ok(Done::default());
                };

                self.count_message()?;
                let sent = discord.message_user(self.id(plan, "user", "user")?, &body);

                return Ok(Done {
                    message_id: Some(sent.await?.id),
                    ..Done::default()
                });
            }
            Action::ManageMessage(step) => self.manage_message(plan, step).await?,
            Action::EditMessage(_) => {
                if let Some(body) = self.message(plan)? {
                    let channel_id = self.id(plan, "channel", "channel")?;
                    let id = self.id(plan, "message", "message")?;
                    discord.edit_message(channel_id, id, &body).await?;
                }
            }
            Action::SetNickname(_) => {
                let id = self.id(plan, "user", "user")?;
                let nickname = self.text(plan, "nickname")?;
                let nickname = (!nickname.is_empty()).then_some(nickname);
                let changes = json!({ "nick": nickname });
                discord.edit_member(guild_id, id, &changes, reason).await?;
            }
            Action::Timeout(_) => {
                let duration = self.text(plan, "duration")?;
                let mut ends = Value::Null;
                if !duration.is_empty() {
                    let allowed = MIN_MUTE_DURATION as f64..=MAX_MUTE_DURATION as f64;
                    let time = parse_duration(&duration).filter(|time| allowed.contains(time));
                    let Some(at) = time.and_then(until) else {
                        let problem = "Use a timeout from 1 minute to 28 days.";
                        return Ok(Done::error(problem));
                    };
                    ends = timeout_until(at);
                }

                let id = self.id(plan, "user", "user")?;
                let changes = json!({ "communication_disabled_until": ends });
                discord.edit_member(guild_id, id, &changes, reason).await?;
            }
            Action::UpdateInfraction(_) => return self.update_infraction(plan).await,
            Action::DeleteInfraction(step) => return self.delete_infraction(plan, step).await,
            _ => {}
        }

        Ok(Done::default())
    }

    async fn manage_message(&self, plan: &Plan, step: &ManageMessage) -> Result<(), End> {
        let app = self.start.app;
        let channel_id: ChannelId = self.id(plan, "channel", "channel")?;
        let id: MessageId = self.id(plan, "message", "message")?;
        let reason = self.audit_reason();
        match step.action {
            MessageChange::Delete => {
                app.deletions.announce(&[id], None);
                let deleted = app.discord.delete_message(channel_id, id, Some(&reason));
                if let Err(error) = deleted.await {
                    app.deletions.retract([id]);
                    return Err(error.into());
                }

                let guild_id = self.start.settings.id;
                app.audit.record(Event {
                    channel_id: Some(channel_id),
                    count: Some(1),
                    ..Event::new(guild_id, AuditAction::MessageDeleted, self.actor())
                });
            }
            MessageChange::Pin => app.discord.pin_message(channel_id, id, &reason).await?,
            MessageChange::Unpin => app.discord.unpin_message(channel_id, id, &reason).await?,
        }

        Ok(())
    }

    async fn update_infraction(&self, plan: &Plan) -> Result<Done, End> {
        let app = self.start.app;
        let settings = self.start.settings;
        let id = self.record_id(plan)?;
        let reason = self.text(plan, "reason")?;
        let duration = self.text(plan, "duration")?;
        let Some(mut infraction) = app.infraction(settings.id, id).await? else {
            return Ok(Done::error(NO_INFRACTION));
        };

        if !duration.is_empty() {
            let is_mute = infraction.action == InfractionAction::Mute;
            let mut expires_at = None;
            let mut is_too_long = true;
            if !is_permanent(&duration) {
                let time = parse_duration(&duration).filter(|time| *time > 0.0);
                expires_at = time.and_then(until);
                if expires_at.is_none() {
                    let problem = "Use a duration such as 1h or 7d, or permanent.";
                    return Ok(Done::error(problem));
                }
                is_too_long = time.is_some_and(|time| time > MAX_MUTE_DURATION as f64);
            }

            if is_mute && is_too_long {
                return Ok(Done::error("Mutes can last up to 28 days."));
            }

            let executor = &self.start.executor;
            infraction = app
                .set_infraction_expiration(settings, &infraction, expires_at, executor, None)
                .await?;
        }

        if !reason.is_empty() {
            let changed = app.set_infraction_reason(settings.id, id, &reason).await?;
            infraction = changed.unwrap_or(infraction);
        }

        Ok(Done {
            infraction: Some(infraction),
            ..Done::default()
        })
    }

    async fn delete_infraction(&self, plan: &Plan, step: &DeleteInfraction) -> Result<Done, End> {
        let app = self.start.app;
        let settings = self.start.settings;
        let id = self.record_id(plan)?;
        let Some(infraction) = app.infraction(settings.id, id).await? else {
            return Ok(Done::error(NO_INFRACTION));
        };

        let mut was_lifted = false;
        if step.undo {
            let executor = &self.start.executor;
            let reason = self.audit_reason();
            let undone = app.undo_punishment(settings, &infraction, executor, Some(&reason));
            was_lifted = matches!(undone.await?, Undone::Lifted);
        }

        let deleted = app.delete_infractions(settings.id, &[id]).await?;
        for infraction in &deleted {
            let event = Event::deleted(infraction, self.actor(), was_lifted, None);
            app.audit.record(event);
        }

        Ok(Done::default())
    }

    /// Saves how a step went, and ends the command if it had to work.
    async fn conclude(
        &mut self,
        plan: &Plan,
        on_error: OnError,
        error: Option<String>,
    ) -> Result<(), End> {
        self.set(
            plan,
            [("ok", json!(error.is_none())), ("error", json!(error))],
        );
        match error {
            Some(error) if on_error == OnError::Fail => {
                self.tell_failure(&error).await;
                Err(End::Ended(Status::Failed, error))
            }
            _ => Ok(()),
        }
    }

    fn set_infraction(&mut self, plan: &Plan, infraction: &Infraction) {
        if let Some(id) = &plan.step.id {
            let own = infraction_variables(infraction);
            let prefix = format!("steps.{id}.infraction.");
            self.values.extend(with_prefix(own, "infraction_", &prefix));
        }
    }

    /// Who the audit log names: the command, in its member's place.
    fn actor(&self) -> Actor {
        Actor {
            id: Some(self.start.executor.id().to_string()),
            name: Some(self.start.command.name().to_owned()),
            ..Actor::of(AuditActorType::Moderator)
        }
    }

    /// What Discord's audit log says about a change.
    fn audit_reason(&self) -> String {
        let command = self.start.command.name();
        let executor = &self.start.executor;
        format!(
            "Custom command \"{command}\" run by {}.",
            executor.user.username
        )
    }
}

fn action(kind: PunishmentKind) -> InfractionAction {
    match kind {
        PunishmentKind::Warn => InfractionAction::Warn,
        PunishmentKind::Mute => InfractionAction::Mute,
        PunishmentKind::Kick => InfractionAction::Kick,
        PunishmentKind::Ban => InfractionAction::Ban,
        PunishmentKind::Unmute => InfractionAction::Unmute,
        PunishmentKind::Unban => InfractionAction::Unban,
    }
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
