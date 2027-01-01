use std::{
    collections::HashMap,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};

use repaint_responses::{Object, Rendered};
use serde::Deserialize;
use serde_json::{Value, json};
use twilight_model::id::{
    Id,
    marker::{ApplicationMarker, AttachmentMarker, GenericMarker, InteractionMarker},
};

use super::{AnyCommand, Failure, Place, Reply, registration::RUNNING};
use crate::{
    app::App,
    lib::{
        cache::{Member, MemberPatch, User, or_default},
        discord::{Attachment, EPHEMERAL, ReceivedMessage},
        infractions::Person,
        settings::GuildSettings,
        utils::{ChannelId, GuildId, MessageId, UserId, created_at},
        variables::member_variables,
    },
};

/// What someone did in Discord's own interface.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum InteractionKind {
    Command,
    Component,
    /// Typing an option that Repaint suggests values for.
    Autocomplete,
    Modal,
}

/// Someone in a server who used a command, button, menu or form.
#[derive(Debug)]
pub struct Interaction {
    pub id: Id<InteractionMarker>,
    pub application_id: Id<ApplicationMarker>,
    pub kind: InteractionKind,
    pub guild_id: GuildId,
    pub channel_id: Option<ChannelId>,
    pub member: Arc<Member>,
    /// The command's name, or nothing for components.
    pub command: String,
    /// The component's or form's ID, or nothing for commands.
    pub custom_id: String,
    /// The user or message a menu was opened on.
    pub target_id: Option<Id<GenericMarker>>,
    /// The subcommand's group and name, for commands that have them.
    pub subcommands: Vec<String>,
    /// What was picked in a menu.
    pub values: Vec<String>,
    /// Whether the message with the button or menu is one that only they see.
    pub is_on_private_message: bool,
    options: Vec<CommandOption>,
    users: HashMap<UserId, Arc<User>>,
    members: HashMap<UserId, Arc<Member>>,
    attachments: HashMap<Id<AttachmentMarker>, Attachment>,
    messages: HashMap<MessageId, ReceivedMessage>,
    fields: HashMap<String, String>,
    /// Anyone who has it can answer, so it's never logged.
    token: Secret,
    is_answered: AtomicBool,
}

#[derive(Deserialize)]
struct Secret(String);

impl std::fmt::Debug for Secret {
    fn fmt(&self, output: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        output.write_str("[token]")
    }
}

#[derive(Deserialize)]
struct Payload {
    id: Id<InteractionMarker>,
    application_id: Id<ApplicationMarker>,
    #[serde(rename = "type")]
    kind: u8,
    token: Secret,
    guild_id: Option<GuildId>,
    channel_id: Option<ChannelId>,
    member: Option<MemberPatch>,
    data: Option<Data>,
    /// The message with the button or menu.
    message: Option<Holder>,
}

#[derive(Deserialize)]
struct Holder {
    #[serde(default)]
    flags: u64,
}

#[derive(Default, Deserialize)]
#[serde(default)]
struct Data {
    #[serde(deserialize_with = "or_default")]
    name: String,
    #[serde(deserialize_with = "or_default")]
    custom_id: String,
    target_id: Option<Id<GenericMarker>>,
    #[serde(deserialize_with = "or_default")]
    options: Vec<CommandOption>,
    #[serde(deserialize_with = "or_default")]
    values: Vec<String>,
    #[serde(deserialize_with = "or_default")]
    components: Vec<Value>,
    #[serde(deserialize_with = "or_default")]
    resolved: Resolved,
}

/// An option someone filled in, or a subcommand with its own options.
#[derive(Debug, Deserialize)]
struct CommandOption {
    name: String,
    value: Option<Value>,
    #[serde(default, deserialize_with = "or_default")]
    focused: bool,
    /// Only subcommands and their groups have these.
    options: Option<Vec<CommandOption>>,
}

/// What the IDs in the options stand for.
#[derive(Default, Deserialize)]
#[serde(default)]
struct Resolved {
    #[serde(deserialize_with = "or_default")]
    users: HashMap<UserId, User>,
    #[serde(deserialize_with = "or_default")]
    members: HashMap<UserId, MemberPatch>,
    #[serde(deserialize_with = "or_default")]
    attachments: HashMap<Id<AttachmentMarker>, Attachment>,
    #[serde(deserialize_with = "or_default")]
    messages: HashMap<MessageId, ReceivedMessage>,
}

impl Interaction {
    /// Reads what Discord sent, or none when it's not in a server or of a kind Repaint doesn't
    /// know.
    pub fn read(data: &str) -> Result<Option<Self>, serde_json::Error> {
        let payload: Payload = serde_json::from_str(data)?;
        let kind = match payload.kind {
            2 => InteractionKind::Command,
            3 => InteractionKind::Component,
            4 => InteractionKind::Autocomplete,
            5 => InteractionKind::Modal,
            _ => return Ok(None),
        };

        let (Some(guild_id), Some(mut member)) = (payload.guild_id, payload.member) else {
            return Ok(None);
        };
        let Some(user) = member.user.take() else {
            return Ok(None);
        };

        let member = Arc::new(member.apply(None, Arc::new(user)));

        let data = payload.data.unwrap_or_default();
        let users: HashMap<_, _> = data
            .resolved
            .users
            .into_iter()
            .map(|(id, user)| (id, Arc::new(user)))
            .collect();

        let members = data
            .resolved
            .members
            .into_iter()
            .filter_map(|(id, member)| {
                let user = Arc::clone(users.get(&id)?);
                Some((id, Arc::new(member.apply(None, user))))
            })
            .collect();

        let mut fields = HashMap::new();
        for component in &data.components {
            read_fields(component, &mut fields);
        }

        // A subcommand is an option of its own, with what was filled in inside.
        let mut options = data.options;
        let mut subcommands = Vec::new();
        while let [
            CommandOption {
                value: None,
                options: inner,
                name,
                ..
            },
        ] = options.as_mut_slice()
        {
            subcommands.push(std::mem::take(name));
            options = inner.take().unwrap_or_default();
        }

        Ok(Some(Self {
            id: payload.id,
            application_id: payload.application_id,
            kind,
            guild_id,
            channel_id: payload.channel_id,
            member,
            command: data.name,
            custom_id: data.custom_id,
            target_id: data.target_id,
            subcommands,
            values: data.values,
            is_on_private_message: payload
                .message
                .is_some_and(|message| message.flags & EPHEMERAL != 0),
            options,
            users,
            members,
            attachments: data.resolved.attachments,
            messages: data.resolved.messages,
            fields,
            token: payload.token,
            is_answered: AtomicBool::new(false),
        }))
    }

    /// Gets who did it.
    pub fn user(&self) -> &Arc<User> {
        &self.member.user
    }

    /// Gets when it was done, in milliseconds since 1970.
    pub fn sent_at(&self) -> i64 {
        created_at(self.id)
    }

    pub fn token(&self) -> &str {
        &self.token.0
    }

    /// Whether Discord already got an answer, if only that one will follow.
    pub fn is_answered(&self) -> bool {
        self.is_answered.load(Ordering::Relaxed)
    }

    pub fn mark_answered(&self) {
        self.is_answered.store(true, Ordering::Relaxed);
    }

    /// Gets what was given for an option, as Discord sends it.
    pub fn option(&self, name: &str) -> Option<&Value> {
        let option = self.options.iter().find(|option| option.name == name)?;
        option.value.as_ref()
    }

    pub fn text(&self, name: &str) -> Option<&str> {
        self.option(name)?.as_str()
    }

    pub fn integer(&self, name: &str) -> Option<i64> {
        self.option(name)?.as_i64()
    }

    pub fn is_on(&self, name: &str) -> Option<bool> {
        self.option(name)?.as_bool()
    }

    /// Gets the ID of the user, role or channel that was picked.
    pub fn picked<Kind>(&self, name: &str) -> Option<Id<Kind>> {
        self.text(name)?.parse().ok()
    }

    pub fn picked_user(&self, name: &str) -> Option<&Arc<User>> {
        self.users.get(&self.picked(name)?)
    }

    /// Gets the member that was picked, or none when the user isn't in the server.
    pub fn picked_member(&self, name: &str) -> Option<&Arc<Member>> {
        self.members.get(&self.picked(name)?)
    }

    /// Gets who was picked, whether they're in the server or not.
    pub fn picked_person(&self, name: &str) -> Option<Person> {
        let member = self.picked_member(name).cloned().map(Person::Member);
        member.or_else(|| self.picked_user(name).cloned().map(Person::User))
    }

    /// Gets the ID of an infraction, note or something else that's counted.
    pub fn record_id(&self, name: &str) -> Option<i32> {
        self.integer(name)?.try_into().ok()
    }

    pub fn picked_file(&self, name: &str) -> Option<&Attachment> {
        self.attachments.get(&self.picked(name)?)
    }

    /// Gets the user a menu was opened on.
    pub fn target_user(&self) -> Option<&Arc<User>> {
        self.users.get(&self.target_id?.cast())
    }

    /// Gets the message a menu was opened on.
    pub fn target_message(&self) -> Option<&ReceivedMessage> {
        self.messages.get(&self.target_id?.cast())
    }

    /// Gets what was typed or picked in a form's field.
    pub fn field(&self, custom_id: &str) -> Option<&str> {
        self.fields.get(custom_id).map(String::as_str)
    }

    /// Gets the option that's being typed, and what's in it so far.
    pub fn focused(&self) -> Option<(&str, String)> {
        let option = self.options.iter().find(|option| option.focused)?;
        let typed = match &option.value {
            Some(Value::String(text)) => text.clone(),
            Some(value) => value.to_string(),
            None => String::new(),
        };
        Some((&option.name, typed))
    }
}

/// Finds a form's fields, which are inside rows and labels. Those with choices have one.
fn read_fields(component: &Value, fields: &mut HashMap<String, String>) {
    let value = component.get("value").unwrap_or(&component["values"][0]);
    if let (Some(id), Some(value)) = (component["custom_id"].as_str(), value.as_str()) {
        fields.insert(id.to_owned(), value.to_owned());
    }

    let inner = component["components"].as_array();

    for component in inner
        .into_iter()
        .flatten()
        .chain(component.get("component"))
    {
        read_fields(component, fields);
    }
}

/// Runs the command someone picked in Discord's command menu, and answers them.
pub async fn run_interaction(
    app: &Arc<App>,
    interaction: &Arc<Interaction>,
) -> Result<(), Failure> {
    let settings = app.settings.guild(interaction.guild_id).await?;
    let name = &interaction.command;
    let place = Place {
        guild_id: Some(settings.id),
        command: Some(name),
        ..Place::default()
    };

    let reply = match settings.command(name) {
        None => {
            let failure = Failure::Other("Repaint has no such command".to_owned());
            app.report(&failure, "Received an unknown application command.", place)
                .reply("command")
        }
        Some(_) if !settings.data.is_command_on(name) => {
            let mut variables =
                member_variables("executor", &app.cache, settings.id, &interaction.member);
            variables.insert("command_name".to_owned(), name.as_str().into());
            settings.reply("command.disabled", variables)?
        }
        Some(command) => {
            let run = async {
                let is_private = settings.is_private(name);
                match &command {
                    AnyCommand::BuiltIn(command) => {
                        if !command.answers_itself {
                            app.discord.defer_reply(interaction, is_private).await?;
                        }
                        (command.on_interaction)(app, interaction, &settings).await
                    }
                    AnyCommand::Custom(command) => {
                        app.discord.defer_reply(interaction, is_private).await?;
                        command.run_picked(app, interaction, &settings).await?;
                        Ok(Reply::none())
                    }
                }
            };

            RUNNING
                .scope((command.clone(), false), run)
                .await
                .unwrap_or_else(|failure| {
                    app.report(
                        &failure,
                        "An error occurred while executing a command.",
                        place,
                    )
                    .reply("command")
                })
        }
    };

    let delete_after = settings.delete_reply_after(name, reply.kind);
    let is_private = settings.is_private(name);

    send_reply(app, interaction, &settings, reply, is_private, delete_after).await
}

/// Sends what a command or component answers.
///
/// # Arguments
///
/// * `is_private` - Whether only whoever did it sees it. A deferred reply decided that already.
/// * `delete_after` - How long until it's deleted, in milliseconds.
pub(super) async fn send_reply(
    app: &Arc<App>,
    interaction: &Arc<Interaction>,
    settings: &GuildSettings,
    reply: Reply,
    is_private: bool,
    delete_after: Option<i64>,
) -> Result<(), Failure> {
    let discord = &app.discord;
    let mut body = match reply.message {
        Some(Rendered::Ready { body, .. }) => body,
        Some(_) => {
            // A server can turn messages off. Discord would say that Repaint is thinking forever.
            if interaction.is_answered() {
                let _ = discord.delete_reply(interaction).await;
            }
            return Ok(());
        }
        None => return Ok(()),
    };

    if interaction.is_answered() {
        discord.edit_reply(interaction, &body, &reply.files).await?;
    } else {
        if is_private {
            hide(&mut body);
        }
        discord.reply(interaction, &body, &reply.files).await?;
    }

    if let Some(after) = delete_after {
        delete_reply_later(app, interaction, None, after);
    }

    if let Some(follow_up) = reply.follow_up {
        let sent = async {
            if let Some(Rendered::Ready { mut body, .. }) = follow_up.await? {
                hide(&mut body);
                discord.follow_up(interaction, &body, &[]).await?;
            }
            Ok(())
        };

        if let Err(failure) = sent.await {
            report_follow_up(app, &failure, settings);
        }
    }

    Ok(())
}

/// Deletes an answer once some time passed.
///
/// # Arguments
///
/// * `id` - The message that followed the reply, or none for the reply itself.
/// * `after` - How long until then, in milliseconds.
pub fn delete_reply_later(
    app: &Arc<App>,
    interaction: &Arc<Interaction>,
    id: Option<MessageId>,
    after: i64,
) {
    let app = Arc::clone(app);
    let interaction = Arc::clone(interaction);
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(after.max(0) as u64)).await;
        let _ = match id {
            Some(id) => app.discord.delete_follow_up(&interaction, id).await,
            None => app.discord.delete_reply(&interaction).await,
        };
    });
}

pub(super) fn report_follow_up(app: &App, failure: &Failure, settings: &GuildSettings) {
    let place = Place {
        guild_id: Some(settings.id),
        ..Place::default()
    };
    app.report(failure, "Send a command's second response.", place);
}

/// Shows a message only to whoever caused it.
pub fn hide(body: &mut Object) {
    let flags = body.get("flags").and_then(|flags| flags.as_u64());
    body.insert(
        "flags".to_owned(),
        json!(flags.unwrap_or_default() | EPHEMERAL),
    );
}

/// Suggests values for the option someone is typing.
pub async fn suggest(app: &Arc<App>, interaction: &Arc<Interaction>) -> Result<(), Failure> {
    let settings = app.settings.guild(interaction.guild_id).await?;
    let name = &interaction.command;

    // Only servers' own commands suggest anything.
    let command = settings.custom_command(name);
    let suggested = match (command, interaction.focused()) {
        (Some(command), Some((option, typed))) if settings.data.is_command_on(name) => {
            command.suggest(&settings, option, &typed)
        }
        _ => Vec::new(),
    };

    Ok(app.discord.suggest(interaction, &suggested).await?)
}
