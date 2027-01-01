//! Buttons and menus that a command waits for.

use std::{collections::HashMap, sync::Arc};

use futures_util::future::join_all;
use jiff::Timestamp;
use repaint_config::{
    custom_commands::{
        ActAs, Action, Allowed, ButtonStyle, FieldStyle, Form, MessageKind, Plan, Presses, Prompt,
        PromptInput,
    },
    expressions::is_truthy,
};
use repaint_database::tables::{CustomCommandRunStatus as Status, CustomCommandSessionKind};
use repaint_responses::{Kind, Object};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use super::{
    CustomCommand,
    queries::{self, Session},
    run::{End, Entry, Flow, Run, Start},
};
use crate::{
    app::App,
    lib::{
        cache::Member,
        handling::{Failure, Interaction, Place, Replier, Reply},
        settings::GuildSettings,
        utils::{UserId, cut},
        variables::{member_variables, object, with_prefix},
    },
};

/// What the IDs of buttons, menus and forms start with. The prompt's ID follows.
const BUTTON: &str = "ccp";
const MENU: &str = "ccm";
const FORM: &str = "ccf";

/// The most rows a message can have.
const MAX_ROWS: usize = 5;

/// How long an interaction can change its messages, in milliseconds. Discord allows 15 minutes.
const TOKEN_LIFETIME: i64 = 14 * 60_000 + 30_000;

/// What a session keeps besides its columns. The TypeScript version reads and writes the same.
#[derive(Deserialize, Serialize)]
pub struct SavedSession {
    #[serde(default)]
    pub variables: Object,
    /// The list of steps the command ends with.
    #[serde(default = "first_list")]
    pub root: String,
    #[serde(default)]
    pub prompt: Option<SavedPrompt>,
    #[serde(default)]
    pub loops: HashMap<String, i64>,
}

fn first_list() -> String {
    "steps".to_owned()
}

/// What a prompt's message looks like.
#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SavedPrompt {
    /// The message's own components, which stay once the prompt is over.
    pub components: Vec<Value>,
    /// Changes the message even when only one member sees it.
    pub webhook: Option<SavedWebhook>,
    /// In milliseconds since 1970.
    pub sent_at: i64,
    pub buttons: Option<Vec<Button>>,
    pub columns: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub menu: Option<Menu>,
    /// Whether the message is the one the webhook's button was on.
    #[serde(default)]
    pub is_original: bool,
}

/// Who can change an interaction's messages. It's never logged.
#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SavedWebhook {
    pub application_id: String,
    pub token: String,
}

#[derive(Clone, Deserialize, Serialize)]
pub struct Button {
    label: String,
    style: ButtonStyle,
    disabled: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    description: Option<String>,
}

#[derive(Clone, Deserialize, Serialize)]
pub struct Menu {
    placeholder: String,
    min: i64,
    max: i64,
}

impl SavedSession {
    pub fn read(values: &Value) -> Self {
        // It can be JSON inside of a text.
        let read = match values {
            Value::String(text) => serde_json::from_str(text).ok(),
            values => Self::deserialize(values).ok(),
        };
        read.unwrap_or_else(|| Self {
            variables: Object::new(),
            root: first_list(),
            prompt: None,
            loops: HashMap::new(),
        })
    }

    pub fn write(&self) -> Value {
        json!(self)
    }
}

fn row(components: Vec<Value>) -> Value {
    json!({ "type": 1, "components": components })
}

impl Menu {
    /// Makes the menu's row.
    ///
    /// # Arguments
    ///
    /// * `chosen` - What was picked, once it's over.
    fn row(&self, buttons: &[Button], id: &str, chosen: Option<&[usize]>) -> Value {
        let options = buttons.iter().enumerate().map(|(index, button)| {
            let mut option = json!({ "label": button.label, "value": index.to_string() });
            if let Some(description) = button.description.as_ref().filter(|text| !text.is_empty()) {
                option["description"] = json!(description);
            }
            if chosen.is_some_and(|chosen| chosen.contains(&index)) {
                option["default"] = true.into();
            }
            option
        });

        let mut menu = json!({
            "type": 3,
            "custom_id": id,
            "disabled": chosen.is_some(),
            "options": options.collect::<Vec<_>>(),
        });

        if !self.placeholder.is_empty() {
            menu["placeholder"] = json!(self.placeholder);
        }

        if chosen.is_none() {
            menu["min_values"] = self.min.into();
            menu["max_values"] = self.max.into();
        }

        row(vec![menu])
    }
}

/// Makes the rows of a prompt's buttons.
///
/// # Arguments
///
/// * `id` - What comes before each button's number in its ID.
/// * `chosen` - What was pressed, once it's over.
fn button_rows(buttons: &[Button], columns: i64, id: &str, chosen: Option<usize>) -> Vec<Value> {
    let buttons = buttons.iter().enumerate().map(|(index, button)| {
        let style = match button.style {
            _ if chosen.is_some_and(|chosen| chosen != index) => 2,
            ButtonStyle::Primary => 1,
            ButtonStyle::Secondary => 2,
            ButtonStyle::Success => 3,
            ButtonStyle::Danger => 4,
        };

        json!({
            "type": 2,
            "style": style,
            "label": button.label,
            "custom_id": format!("{id}:{index}"),
            "disabled": chosen.is_some() || button.disabled,
        })
    });

    let buttons: Vec<_> = buttons.collect();
    let columns = usize::try_from(columns).unwrap_or_default().max(1);
    let rows = buttons.chunks(columns);

    rows.map(|buttons| row(buttons.to_vec())).collect()
}

fn own_components(body: &Object) -> Vec<Value> {
    let components = body.get("components").and_then(Value::as_array);
    components.cloned().unwrap_or_default()
}

impl Run<'_> {
    /// Shows a prompt. The command goes on once it's answered.
    pub(super) async fn prompt(
        &mut self,
        plan: &Plan,
        step: &Prompt,
        path: &str,
    ) -> Result<Flow, End> {
        let Some(mut body) = self.message(plan)? else {
            return Err(End::errored("The prompt's message is empty."));
        };

        let id = new_id();
        self.set(plan, [("session", json!(id))]);

        let mut buttons = Vec::new();
        for (index, choice) in step.choices.iter().enumerate() {
            let label = cut(&self.text(plan, &format!("choices.{index}.label"))?, 80);
            let field = format!("choices.{index}.description");
            let description = if plan.texts.contains_key(&field) {
                Some(cut(&self.text(plan, &field)?, 100))
            } else {
                None
            };
            let disabled = self.evaluate(plan, &format!("choices.{index}.disabled"))?;
            buttons.push(Button {
                label: if label.is_empty() {
                    cut(&choice.label, 80)
                } else {
                    label
                },
                style: choice.style,
                disabled: is_truthy(&disabled),
                description,
            });
        }

        let count = buttons.len() as i64;
        let menu = (step.input == PromptInput::Menu).then(|| Menu {
            placeholder: cut(&step.placeholder, 150),
            min: step.min_choices.min(count),
            max: step.max_choices.min(count),
        });
        let rows = match &menu {
            Some(menu) => vec![menu.row(&buttons, &format!("{MENU}:{id}"), None)],
            None => button_rows(&buttons, step.columns, &format!("{BUTTON}:{id}"), None),
        };
        let own = own_components(&body);
        let components = [own.clone(), rows].concat();
        if components.len() > MAX_ROWS {
            return Err(End::errored(
                "The prompt's message and buttons need more than Discord's 5 rows.",
            ));
        }

        body.insert("components".to_owned(), components.into());

        // In a loop, a prompt can take over its own message from the last turn, like a board. A
        // different prompt's message, such as a private one, stays as it is.
        let replier = self.start.replier;
        let is_same = matches!(&self.start.entry, Entry::Pressed { prompt, .. } if prompt == path);
        let is_in_place = step.in_place && is_same && replier.can_edit_source();
        self.count_message()?;
        let message_id = if is_in_place {
            replier.edit_source(&body).await?
        } else {
            replier
                .answer_with(body, step.ephemeral, Kind::Normal)
                .await?
        };

        let allowed_user_id = match step.allowed {
            Allowed::Member => {
                let id: UserId = self.id(plan, "allowed_user", "member")?;
                Some(id.to_string())
            }
            Allowed::Executor => Some(self.start.executor.id().to_string()),
            Allowed::MembersWithAccess => None,
        };

        let prompt = SavedPrompt {
            components: own,
            webhook: replier.token().map(|(id, token)| SavedWebhook {
                application_id: id.to_string(),
                token: token.to_owned(),
            }),
            sent_at: Timestamp::now().as_millisecond(),
            buttons: Some(buttons),
            columns: Some(step.columns),
            menu,
            is_original: is_in_place,
        };

        let session = Session {
            id,
            message_id: Some(message_id.to_string()),
            allowed_user_id,
            ..self.session(path, step.expires_after_ms, Some(prompt))
        };

        self.save_session(CustomCommandSessionKind::Prompt, session)
            .await?;
        let why = "Waiting for a prompt's button.".to_owned();

        Err(End::Ended(Status::Paused, why))
    }
}

impl Session {
    /// Leaves a prompt's message with its own components. It may be gone already.
    pub async fn take_buttons_away(&self, app: &App) {
        let Some(id) = self.message_id() else {
            return;
        };

        let prompt = SavedSession::read(&self.values).prompt;
        let own = prompt.as_ref().map(|prompt| &prompt.components);
        let body = object!({ "components": own.cloned().unwrap_or_default() });
        let now = Timestamp::now().as_millisecond();
        let webhook = prompt
            .as_ref()
            .filter(|prompt| now - prompt.sent_at < TOKEN_LIFETIME)
            .and_then(|prompt| Some((prompt.webhook.as_ref()?, prompt.is_original)));
        let _ = match webhook {
            Some((webhook, is_original)) => {
                let message = if is_original {
                    "@original".to_owned()
                } else {
                    id.to_string()
                };
                let SavedWebhook {
                    application_id,
                    token,
                } = webhook;
                app.discord
                    .edit_with_token(application_id, token, &message, &body)
                    .await
            }
            None => app.discord.edit_message(self.channel_id, id, &body).await,
        };
    }
}

/// What was used, from its ID.
struct Pressed<'a> {
    kind: &'a str,
    session: &'a str,
    chosen: Vec<usize>,
}

impl<'a> Pressed<'a> {
    fn read(interaction: &'a Interaction) -> Option<Self> {
        let mut parts = interaction.custom_id.split(':');
        let kind = parts.next()?;
        let session = parts.next()?;
        let is_id = session.len() == 32 && session.bytes().all(|byte| byte.is_ascii_hexdigit());
        let chosen = match (kind, parts.next()) {
            (BUTTON | FORM, Some(index)) => vec![index.parse().ok()?],
            (MENU, None) => {
                let values = interaction.values.iter();
                let mut chosen: Vec<usize> =
                    values.filter_map(|value| value.parse().ok()).collect();
                chosen.sort_unstable();
                chosen
            }
            _ => return None,
        };

        (is_id && parts.next().is_none()).then_some(Self {
            kind,
            session,
            chosen,
        })
    }
}

/// Goes on with a command once someone answered its prompt.
pub async fn press(
    app: &Arc<App>,
    interaction: &Arc<Interaction>,
    settings: &Arc<GuildSettings>,
) -> Result<Reply, Failure> {
    let Some(pressed) = Pressed::read(interaction) else {
        return Err(Failure::Other(format!(
            "Repaint has no component \"{}\"",
            interaction.custom_id
        )));
    };

    let member = &interaction.member;

    let mut connection = app.database.get().await?;
    let session = queries::prompt(&mut connection, pressed.session).await?;
    drop(connection);

    let name = session.as_ref().map(|session| session.command.as_str());
    let mut variables = member_variables("executor", &app.cache, settings.id, member);
    variables.extend(object!({ "command_name": name.unwrap_or("command") }));
    let refuse = |kind: MessageKind| {
        let response = kind.default_response().unwrap_or("command.prompt_expired");
        settings.reply(response, variables.clone())
    };

    let command = name.and_then(|name| settings.custom_command(name));
    let (Some(session), Some(command)) = (&session, command) else {
        return refuse(MessageKind::Expired);
    };

    let is_here = session.guild_id == settings.id && session.hash == command.hash;
    if !is_here || session.due_at <= Timestamp::now() {
        return refuse(MessageKind::Expired);
    }

    let is_allowed = match &session.allowed_user_id {
        Some(id) => *id == member.id().to_string(),
        None => app.may_use(settings, member, command).await?,
    };
    if !is_allowed {
        return refuse(MessageKind::NotAllowed);
    }
    let Some(Action::Prompt(prompt)) = command
        .step(&session.step_path)
        .map(|plan| &plan.step.action)
    else {
        return refuse(MessageKind::Expired);
    };

    let choices: Option<Vec<_>> = pressed
        .chosen
        .iter()
        .map(|index| prompt.choices.get(*index))
        .collect();
    let Some(&choice) = choices.as_ref().and_then(|choices| choices.first()) else {
        return refuse(MessageKind::Expired);
    };

    // A button with a form asks first. The command goes on once that's sent.
    if let Some(form) = choice.form.as_ref().filter(|_| pressed.kind == BUTTON) {
        let id = format!("{FORM}:{}:{}", pressed.session, pressed.chosen[0]);
        app.discord
            .show_modal(interaction, &form_modal(form, id))
            .await?;
        return Ok(Reply::none());
    }

    let answer = Answer {
        app,
        settings,
        interaction,
        command,
        prompt,
        chosen: pressed.chosen,
    };

    let may_go_on = if prompt.presses == Presses::Many {
        let mut current = None;

        if prompt.once_per_member {
            let mut connection = app.database.get().await?;
            let pressed = queries::press_once(&mut connection, &session.id, member.id()).await?;
            let Some(pressed) = pressed else {
                let mut others = session.pressed_by.iter().flatten();
                let is_repeated = others.any(|id| *id == member.id().to_string());
                return refuse(if is_repeated {
                    MessageKind::AlreadyPressed
                } else {
                    MessageKind::Expired
                });
            };

            current = Some(pressed);
        }

        // The buttons stay, so the next member can press too.
        app.discord.defer_update(interaction).await?;

        answer
            .go_on(current.as_ref().unwrap_or(session), None)
            .await?
    } else {
        // Whoever takes the session first goes on, so a second press can't run the same steps.
        let mut connection = app.database.get().await?;
        let taken = queries::take_session(&mut connection, &session.id).await?;
        drop(connection);

        let Some(taken) = taken else {
            return refuse(MessageKind::Expired);
        };

        let saved = SavedSession::read(&taken.values);
        let body = object!({ "components": answer.answered(saved.prompt.as_ref()) });
        app.discord.update_message(interaction, &body).await?;

        answer.go_on(&taken, Some(saved.root)).await?
    };

    if may_go_on {
        Ok(Reply::none())
    } else {
        refuse(MessageKind::NotAllowed)
    }
}

/// Someone's answer to a prompt.
struct Answer<'a> {
    app: &'a Arc<App>,
    settings: &'a Arc<GuildSettings>,
    interaction: &'a Arc<Interaction>,
    command: &'a Arc<CustomCommand>,
    prompt: &'a Prompt,
    chosen: Vec<usize>,
}

impl Answer<'_> {
    /// Gets a message's components with what was chosen, and nothing left to press.
    fn answered(&self, saved: Option<&SavedPrompt>) -> Vec<Value> {
        let own = saved.map_or(&[][..], |saved| &saved.components);
        let unsaved: Vec<_> = self
            .prompt
            .choices
            .iter()
            .map(|choice| Button {
                label: choice.label.clone(),
                style: choice.style,
                disabled: false,
                description: None,
            })
            .collect();

        let buttons = saved
            .and_then(|saved| saved.buttons.as_deref())
            .unwrap_or(&unsaved);
        let rows = match saved.and_then(|saved| saved.menu.as_ref()) {
            Some(menu) => vec![menu.row(buttons, &format!("{MENU}:done"), Some(&self.chosen))],
            None => {
                let columns = saved.and_then(|saved| saved.columns).unwrap_or(5);
                let chosen = self.chosen.first().copied();
                button_rows(buttons, columns, &format!("{BUTTON}:done"), chosen)
            }
        };

        own.iter().cloned().chain(rows).collect()
    }

    /// Runs the steps of what was chosen.
    ///
    /// # Arguments
    ///
    /// * `root` - The list of steps the command goes on in afterwards.
    ///
    /// # Returns
    ///
    /// Whether whoever the steps act for may still use the command.
    async fn go_on(self, session: &Session, root: Option<String>) -> Result<bool, Failure> {
        let app = self.app;
        let settings = self.settings;
        let command = self.command;
        let member = &self.interaction.member;
        let channel = app.discord.channel(settings.id, session.channel_id).await?;
        let Some(channel) = channel else {
            return Ok(true);
        };

        let is_for_executor = self.prompt.act_as == ActAs::Executor;
        let executor: Option<Arc<Member>> = if is_for_executor && session.executor_id != member.id()
        {
            let executor = app.discord.member(settings.id, session.executor_id).await;
            executor.ok().flatten()
        } else {
            Some(Arc::clone(member))
        };
        let Some(executor) = executor else {
            return Ok(false);
        };
        if !app.may_use(settings, &executor, command).await? {
            return Ok(false);
        }

        let mut saved = SavedSession::read(&session.values);
        let plan = command.step(&session.step_path);
        if let Some(id) = plan.and_then(|plan| plan.step.id.as_ref()) {
            saved.variables.extend(self.results(id));
        }

        let start = Start {
            app,
            settings,
            command,
            executor,
            channel,
            replier: &Replier::to_component(app, settings, command.name(), self.interaction),
            values: saved.variables,
            loops: saved.loops,
            entry: Entry::Pressed {
                prompt: session.step_path.clone(),
                choices: self.chosen,
                root,
            },
        };

        start.run().await;

        Ok(true)
    }

    /// What the steps can read about the answer.
    fn results(&self, id: &str) -> Object {
        let prompt = self.prompt;
        let interaction = self.interaction;
        let prefix = format!("steps.{id}.");
        let chosen: Vec<_> = self
            .chosen
            .iter()
            .filter_map(|index| prompt.choices.get(*index))
            .collect();
        let first = chosen.first();

        let values: Vec<_> = chosen.iter().map(|choice| &choice.value).collect();
        let mut results = object!({
            format!("{prefix}choice"): first.map(|choice| &choice.value),
            format!("{prefix}choices"): values,
            format!("{prefix}choice.label"): first.map(|choice| &choice.label),
        });
        let member = &interaction.member;
        let user = member_variables("user", &self.app.cache, self.settings.id, member);
        results.extend(with_prefix(user, "user_", &format!("{prefix}user.")));

        // Every form's fields are there, since later steps can read them whatever was pressed.
        let forms = prompt
            .choices
            .iter()
            .filter_map(|choice| choice.form.as_ref());
        for field in forms.flat_map(|form| &form.fields) {
            results.insert(format!("{prefix}form.{}", field.name), Value::Null);
        }

        let form = first.and_then(|choice| choice.form.as_ref());
        for field in form.into_iter().flat_map(|form| &form.fields) {
            let typed = interaction.field(&field.name).map(repaint_text::trim);
            let typed = typed.filter(|typed| !typed.is_empty());
            results.insert(format!("{prefix}form.{}", field.name), json!(typed));
        }

        results
    }
}

fn form_modal(form: &Form, id: String) -> Value {
    let fields = form.fields.iter().map(|field| {
        let mut input = json!({
            "type": 4,
            "custom_id": field.name,
            "style": match field.style {
                FieldStyle::Short => 1,
                FieldStyle::Paragraph => 2,
            },
            "required": field.required,
        });

        if !field.placeholder.is_empty() {
            input["placeholder"] = json!(field.placeholder);
        }

        if let Some(length) = field.min_length {
            input["min_length"] = length.into();
        }

        if let Some(length) = field.max_length {
            input["max_length"] = length.into();
        }

        json!({ "type": 18, "label": field.label, "component": input })
    });

    json!({
        "custom_id": id,
        "title": form.title,
        "components": fields.collect::<Vec<_>>(),
    })
}

// Goes on with commands that waited: for a time, or for an answer that never came.

/// The most schedules that run at once.
const BATCH: i64 = 25;

impl Run<'_> {
    /// Describes what's needed to go on later.
    ///
    /// # Arguments
    ///
    /// * `path` - The prompt or schedule it goes on from.
    /// * `delay` - How long until it's due, in milliseconds.
    pub(super) fn session(&self, path: &str, delay: i64, prompt: Option<SavedPrompt>) -> Session {
        let start = &self.start;
        let saved = SavedSession {
            variables: self.values.clone(),
            root: start.entry.root(),
            prompt,
            loops: start.loops.clone(),
        };

        let due = Timestamp::now().as_millisecond().saturating_add(delay);

        Session {
            id: new_id(),
            guild_id: start.settings.id,
            command: start.command.name().to_owned(),
            hash: start.command.hash.clone(),
            step_path: path.to_owned(),
            values: saved.write(),
            executor_id: start.executor.id(),
            channel_id: start.channel.id,
            message_id: None,
            allowed_user_id: None,
            pressed_by: None,
            due_at: Timestamp::from_millisecond(due).unwrap_or(Timestamp::MAX),
        }
    }

    pub(super) async fn save_session(
        &self,
        kind: CustomCommandSessionKind,
        session: Session,
    ) -> Result<(), End> {
        let mut connection = self.start.app.database.get().await?;
        Ok(queries::save_session(&mut connection, kind, &session).await?)
    }
}

pub(super) fn new_id() -> String {
    uuid::Uuid::new_v4().simple().to_string()
}

/// Runs the schedules that are due, and ends the prompts nobody can answer anymore.
pub async fn continue_sessions(app: &Arc<App>) -> Result<(), Failure> {
    let (schedules, prompts) = tokio::join!(run_schedules(app), end_prompts(app));
    schedules.and(prompts)
}

async fn run_schedules(app: &Arc<App>) -> Result<(), Failure> {
    let mut connection = app.database.get().await?;
    let due = queries::take_due(&mut connection, BATCH).await?;
    drop(connection);

    for session in due {
        let operation = "Run scheduled custom command steps.";
        let entry = |_: &CustomCommand| Some(Entry::Scheduled(session.step_path.clone()));
        go_on(app, &session, operation, entry).await;
    }

    Ok(())
}

async fn end_prompts(app: &Arc<App>) -> Result<(), Failure> {
    let mut connection = app.database.get().await?;
    let expired = queries::take_expired(&mut connection).await?;
    drop(connection);

    join_all(expired.iter().map(|session| session.take_buttons_away(app))).await;

    for session in &expired {
        let operation = "Run a custom command's steps for an expired prompt.";
        go_on(app, session, operation, |command| {
            let Plan { step, .. } = command.step(&session.step_path)?;
            let Action::Prompt(prompt) = &step.action else {
                return None;
            };

            let is_many = prompt.presses == Presses::Many;
            let has_steps = is_many || !prompt.expired.is_empty();

            has_steps.then(|| Entry::Expired {
                prompt: session.step_path.clone(),
                root: is_many.then(|| SavedSession::read(&session.values).root),
            })
        })
        .await;
    }

    Ok(())
}

/// Goes on with a command in the channel it was used in.
async fn go_on(
    app: &Arc<App>,
    session: &Session,
    operation: &str,
    entry: impl FnOnce(&CustomCommand) -> Option<Entry>,
) {
    let result = async {
        let settings = app.settings.guild(session.guild_id).await?;
        let command = settings.custom_command(&session.command);
        let Some(command) = command.filter(|command| command.hash == session.hash) else {
            return Ok(());
        };
        let Some(entry) = entry(command) else {
            return Ok(());
        };

        let executor = app.discord.member(settings.id, session.executor_id).await?;
        let channel = app.discord.channel(settings.id, session.channel_id).await?;
        let (Some(executor), Some(channel)) = (executor, channel) else {
            return Ok(());
        };

        let may_use = app.may_use(&settings, &executor, command).await?;
        let saved = SavedSession::read(&session.values);
        let start = Start {
            app,
            settings: &settings,
            command,
            executor,
            replier: &Replier::to_channel(app, &settings, command.name(), channel.id),
            channel,
            values: saved.variables,
            loops: saved.loops,
            entry,
        };

        if may_use {
            start.run().await;
        } else {
            let why = "The member lost access before the steps ran.";
            start.record(Status::Denied, Some(why), Some(&session.step_path), 0, 0);
        }

        Ok::<_, Failure>(())
    };

    if let Err(failure) = result.await {
        let place = Place {
            command: Some(&session.command),
            ..Place::server(session.guild_id)
        };
        app.report(&failure, operation, place);
    }
}
