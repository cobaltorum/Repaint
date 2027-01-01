//! What the commands that punish someone have in common.

use std::{cmp::Reverse, sync::Arc};

use futures_util::future::join_all;
use repaint_config::moderation::ManagementNotification;
use repaint_database::tables::InfractionAction;
use repaint_responses::{Object, Rendered};
use repaint_text::{format_duration, is_permanent, is_whitespace, length, parse_duration, trim};
use serde_json::{Value, json};

use super::{
    EVIDENCE_FLAG, EvidenceFiles, FILES_FLAG, Infraction, MAX_AUDIT_REASON_LENGTH, MessageEvidence,
    NO_FILES_FLAG, Order, PURGE_FLAG, PURGE_PERMISSIONS, Person, Punishment, PurgeRequest, Undone,
    evidence_option, file_option, key, punish::purge_option,
};
use crate::{
    app::App,
    arguments::Arguments,
    commands,
    lib::{
        audit_log::{Action, Actor, Event},
        cache::{Member, User},
        handling::{
            Asker, Failure, Flag, IncomingMessage, Interaction, Place, Prompts, Reply, confirm_row,
        },
        logging::Category,
        purge::is_recent,
        settings::GuildSettings,
        utils::{ChannelId, MessageId, UserId, form_title},
        variables::{member_variables, object, seconds, utc_date},
    },
};

/// The flags of a command that gives a punishment, and of one that ends it.
pub const PUNISHMENT_FLAGS: &[Flag] = &[EVIDENCE_FLAG, PURGE_FLAG, FILES_FLAG, NO_FILES_FLAG];
pub const LIFT_FLAGS: &[Flag] = &[EVIDENCE_FLAG, FILES_FLAG, NO_FILES_FLAG];

fn lifts(action: InfractionAction) -> bool {
    matches!(action, InfractionAction::Unmute | InfractionAction::Unban)
}

/// Whether the punishment can have an end.
fn has_expiration(action: InfractionAction) -> bool {
    use InfractionAction::{Ban, Mute, Warn};
    matches!(action, Warn | Mute | Ban)
}

/// The options of a command that punishes someone or ends that.
///
/// # Arguments
///
/// * `expiration` - What the option for its length says, for what can have one.
pub fn options(target: &str, expiration: Option<&str>, reason: &str, has_purge: bool) -> Value {
    let mut options = vec![json!({
        "name": "target",
        "type": 6,
        "description": target,
        "required": true,
    })];

    options.extend(expiration.map(|description| {
        json!({
            "name": "expiration",
            "type": 3,
            "description": description,
            "required": false,
        })
    }));
    options.push(json!({
        "name": "reason",
        "type": 3,
        "description": reason,
        "required": false,
        "min_length": 1,
        "max_length": super::MAX_REASON_LENGTH,
    }));
    options.extend([evidence_option(), file_option()]);
    options.extend(has_purge.then(purge_option));

    options.into()
}

/// Punishes the picked member or user.
pub async fn punish_picked(
    app: &Arc<App>,
    interaction: &Interaction,
    settings: &Arc<GuildSettings>,
    action: InfractionAction,
) -> Result<Reply, Failure> {
    let member = interaction.picked_member("target").cloned();
    let user = interaction.picked_user("target").cloned();
    let target = match action {
        InfractionAction::Unban => user.map(Person::User),
        InfractionAction::Ban => member.map(Person::Member).or(user.map(Person::User)),
        _ => member.map(Person::Member),
    };
    let target = target.ok_or_else(|| Failure::Other("the target isn't a member".to_owned()))?;

    let executor = &interaction.member;
    let words = interaction
        .text("evidence")
        .unwrap_or_default()
        .split_whitespace();
    let files = EvidenceFiles::picked([interaction.picked_file("file")]);
    let evidence = match settings.read_evidence(app, executor, words, files)? {
        Ok(evidence) => evidence,
        Err(refusal) => return Ok(refusal),
    };
    let request = PurgeRequest {
        count: interaction.integer("purge").map(|count| count as f64),
        channel_id: interaction.channel_id,
        target_id: target.id(),
        replied_id: None,
        executor,
    };

    let purge = match app.prepare_purge(settings, request).await? {
        Ok(purge) => purge,
        Err(refusal) => return Ok(refusal),
    };

    let data = Punishment {
        reason: interaction.text("reason").map(str::to_owned),
        expiration: interaction.text("expiration").map(str::to_owned),
        evidence: evidence.items,
        media: evidence.media,
        purge,
        ..Punishment::new(action, target, Arc::clone(executor))
    };

    Ok(app.punish(settings, data).await?.reply)
}

/// Punishes whoever a message names, or else whoever wrote the message it replies to.
pub async fn punish_typed(
    app: &Arc<App>,
    message: &IncomingMessage,
    mut arguments: Arguments,
    settings: &Arc<GuildSettings>,
    action: InfractionAction,
) -> Result<Reply, Failure> {
    let Some(executor) = &message.member else {
        return Ok(Reply::none());
    };

    let refuse = |reason: &str| {
        let variables = member_variables("executor", &app.cache, settings.id, executor);
        settings.reply(&format!("{}.{reason}", key(action)), variables)
    };

    // Ending a punishment always names its member.
    let replied = message.replied.as_ref().filter(|_| !lifts(action));
    if arguments.is_finished() && replied.is_none() {
        return refuse("target_required");
    }

    let author_id = replied.map(|replied| replied.author.id);
    let discord = &app.discord;
    let target = match action {
        InfractionAction::Ban => arguments.person(discord, author_id).await?,
        InfractionAction::Unban => arguments.user(discord).await?.map(Person::User),
        _ => arguments
            .member(discord, author_id)
            .await?
            .map(Person::Member),
    };
    let Some(target) = target else {
        return refuse("target_not_found");
    };

    let expiration = if has_expiration(action) {
        arguments.duration(false)
    } else {
        None
    };
    let reason = arguments.rest();
    let replied = replied.filter(|replied| replied.author.id == target.id());
    let files = EvidenceFiles::typed(message, &arguments, replied.is_some());

    let words = arguments.values(EVIDENCE_FLAG.keys);
    let evidence = match settings.read_evidence(app, executor, words, files)? {
        Ok(evidence) => evidence,
        Err(refusal) => return Ok(refusal),
    };
    let count = arguments.value(PURGE_FLAG.keys);
    let request = PurgeRequest {
        // What isn't a number is refused like one that's out of range.
        count: count.map(|count| repaint_text::parse_number(count).unwrap_or_default()),
        channel_id: Some(message.channel_id),
        target_id: target.id(),
        replied_id: replied.map(|replied| replied.id),
        executor,
    };

    let purge = match app.prepare_purge(settings, request).await? {
        Ok(purge) => purge,
        Err(refusal) => return Ok(refusal),
    };

    let data = Punishment {
        reason,
        expiration,
        evidence: evidence.items,
        media: evidence.media,
        purge,
        ..Punishment::new(action, target, Arc::clone(executor))
    };

    Ok(app.punish(settings, data).await?.reply)
}

// The form that punishes whoever a menu was opened on.

/// How the form's ID starts. Who it's about follows, then the message, then whether it asks for a
/// purge.
pub const PUNISH_FORM: &str = "punish:";

const ACTIONS: [InfractionAction; 4] = [
    InfractionAction::Warn,
    InfractionAction::Mute,
    InfractionAction::Kick,
    InfractionAction::Ban,
];

/// Opens the form.
///
/// # Arguments
///
/// * `message_id` - The message it's about, if the menu was opened on one.
pub async fn open_form(
    app: &App,
    interaction: &Interaction,
    settings: &GuildSettings,
    target: &User,
    message_id: Option<MessageId>,
) -> Result<Reply, Failure> {
    let can_purge = interaction.channel_id.is_some_and(|channel_id| {
        let member = &interaction.member;
        let permissions = app
            .cache
            .channel_permissions(settings.id, channel_id, member);
        permissions.is_some_and(|permissions| permissions.contains(PURGE_PERMISSIONS))
    });

    let form = punish_form(settings, target, message_id, can_purge);
    app.discord.show_modal(interaction, &form).await?;

    Ok(Reply::none())
}

fn punish_form(
    settings: &GuildSettings,
    target: &User,
    message_id: Option<MessageId>,
    can_purge: bool,
) -> Value {
    let options: Vec<_> = ACTIONS
        .iter()
        .map(|action| json!({ "label": action.name(), "value": action.name() }))
        .collect();
    let needs_duration = settings
        .default_expiration(InfractionAction::Mute)
        .is_none();
    let needing_reason: Vec<_> = ACTIONS
        .iter()
        .filter(|action| settings.requires_reason(**action))
        .map(|action| action.name())
        .collect();
    let always_needs_reason = needing_reason.len() == ACTIONS.len();

    let mut reason = json!({
        "type": 18,
        "label": "Reason",
        "component": {
            "type": 4,
            "custom_id": "reason",
            "style": 2,
            "required": always_needs_reason,
            "max_length": super::MAX_REASON_LENGTH,
            "placeholder": "Why is this action being taken?",
        },
    });

    if !needing_reason.is_empty() && !always_needs_reason {
        reason["description"] = format!("Required for: {}.", needing_reason.join(", ")).into();
    }

    let mut fields = vec![
        json!({
            "type": 18,
            "label": "Punishment",
            "component": {
                "type": 3,
                "custom_id": "action",
                "placeholder": "Choose a punishment",
                "options": options,
            },
        }),
        json!({
            "type": 18,
            "label": "Duration",
            "description": if needs_duration {
                "Required for mutes. Kicks don't use it."
            } else {
                "Leave it empty for the default. Kicks don't use it."
            },
            "component": {
                "type": 4,
                "custom_id": "expiration",
                "style": 1,
                "required": false,
                "max_length": 32,
                "placeholder": "For example: 30m or 7d",
            },
        }),
        reason,
    ];

    let mut custom_id = format!("{PUNISH_FORM}{}", target.id);
    if let Some(id) = message_id {
        custom_id.push_str(&format!(":{id}"));
    }

    if can_purge {
        custom_id.push_str(":purge");
        fields.push(json!({
            "type": 18,
            "label": "Purge their last messages",
            "description": if message_id.is_some_and(is_recent) {
                "1 to 100, in this channel. Enter 1 to delete only the message you chose."
            } else {
                "1 to 100, in this channel. Leave it empty to keep them."
            },
            "component": {
                "type": 4,
                "custom_id": "purge",
                "style": 1,
                "required": false,
                "max_length": 3,
                "placeholder": "For example: 10",
            },
        }));
    }

    json!({
        "custom_id": custom_id,
        "title": form_title(&format!("Punish {}", target.username)),
        "components": fields,
    })
}

/// Who a form is about, from its ID.
fn read_id(custom_id: &str) -> Option<(UserId, Option<MessageId>, bool)> {
    let mut parts = custom_id.strip_prefix(PUNISH_FORM)?.split(':').peekable();
    let target_id = parts.next()?.parse().ok()?;
    let message_id = match parts.peek() {
        None | Some(&"purge") => None,
        Some(_) => Some(parts.next()?.parse().ok()?),
    };
    Some((target_id, message_id, parts.next() == Some("purge")))
}

/// Punishes someone the way the form says.
pub async fn punish_from_form(
    app: &Arc<App>,
    interaction: &Interaction,
    settings: &Arc<GuildSettings>,
) -> Result<Reply, Failure> {
    let unreadable = || Failure::Other("the form can't be read".to_owned());
    let id = read_id(&interaction.custom_id).ok_or_else(unreadable)?;
    let (target_id, message_id, can_purge) = id;
    let channel_id = interaction.channel_id.ok_or_else(unreadable)?;
    let executor = &interaction.member;
    let discord = &app.discord;
    discord.defer_reply(interaction, true).await?;

    let field = |name| {
        let text = interaction.field(name).map(repaint_text::trim);
        text.filter(|text| !text.is_empty())
    };
    let action = field("action").and_then(super::parse_action);
    let action = action
        .filter(|action| ACTIONS.contains(action))
        .ok_or_else(unreadable)?;
    let command = if message_id.is_some() {
        &commands::PUNISH_AUTHOR
    } else {
        &commands::PUNISH
    };
    let refusal = app.command_refusal(settings, executor, Some(channel_id), command.name);
    if let Some(refusal) = refusal.await? {
        return Ok(refusal);
    }

    // A ban works on someone who left. The other punishments need them in the server.
    let member = discord.member(settings.id, target_id).await?;
    let target = match member {
        Some(member) => Some(Person::Member(member)),
        None if action == InfractionAction::Ban => discord.user(target_id).await?.map(Person::User),
        None => None,
    };
    let Some(target) = target else {
        let variables = member_variables("executor", &app.cache, settings.id, executor);
        return settings.reply(&format!("{}.target_not_found", key(action)), variables);
    };

    // Its author may have deleted it meanwhile, which leaves the stored copy but no files.
    let message = match message_id {
        Some(id) => discord.message(channel_id, id).await.unwrap_or_default(),
        None => None,
    };
    let files = EvidenceFiles::of_message(message.as_ref());
    let evidence = match settings.read_evidence(app, executor, [], files)? {
        Ok(evidence) => evidence,
        Err(refusal) => return Ok(refusal),
    };
    let count = field("purge").filter(|_| can_purge);
    let request = PurgeRequest {
        count: count.map(|count| repaint_text::parse_number(count).unwrap_or_default()),
        channel_id: Some(channel_id),
        target_id,
        // The message goes first, unless it's too old to purge.
        replied_id: message_id.filter(|id| is_recent(*id)),
        executor,
    };

    let purge = match app.prepare_purge(settings, request).await? {
        Ok(purge) => purge,
        Err(refusal) => return Ok(refusal),
    };

    let data = Punishment {
        reason: field("reason").map(str::to_owned),
        expiration: field("expiration").map(str::to_owned),
        evidence: evidence.items,
        media: evidence.media,
        message: message_id.map(|id| MessageEvidence {
            message,
            id,
            author_id: target_id,
            channel_id,
        }),
        purge,
        ..Punishment::new(action, target, Arc::clone(executor))
    };

    Ok(app.punish(settings, data).await?.reply)
}

// Punishing several people at once, each with their own reason.

/// The most people at once.
const LIMIT: usize = 10;

/// How the form's ID starts. The command's name follows.
pub const MASS_FORM: &str = "mass-punish:";

/// The commands and what each does.
const COMMANDS: [(&str, InfractionAction, &str); 6] = [
    ("masswarn", InfractionAction::Warn, "Warned"),
    ("massmute", InfractionAction::Mute, "Muted"),
    ("massunmute", InfractionAction::Unmute, "Unmuted"),
    ("masskick", InfractionAction::Kick, "Kicked"),
    ("massban", InfractionAction::Ban, "Banned"),
    ("massunban", InfractionAction::Unban, "Unbanned"),
];

fn is_timed(action: InfractionAction) -> bool {
    use InfractionAction::{Ban, Mute, Warn};
    matches!(action, Warn | Mute | Ban)
}

fn find(name: &str) -> Option<(InfractionAction, &'static str)> {
    let mut commands = COMMANDS.iter();
    let (_, action, done) = commands.find(|(known, ..)| *known == name)?;
    Some((*action, done))
}

#[derive(Clone, Debug, PartialEq)]
struct Entry {
    user_id: UserId,
    expiration: Option<String>,
    reason: Option<String>,
}

/// Reads who's punished, one line for each reason, or gets the number of a line that names nobody.
fn read(list: &str, is_timed: bool) -> Result<Vec<Entry>, usize> {
    let mut entries = Vec::new();
    for (index, line) in list.split('\n').enumerate() {
        let mut rest = trim(line);
        if rest.is_empty() {
            continue;
        }

        // Naming someone twice on one line is a slip. On two lines, they get both reasons.
        let mut ids: Vec<UserId> = Vec::new();
        while let Some((id, after)) = take_person(rest) {
            if !ids.contains(&id) {
                ids.push(id);
            }
            rest = after;
        }

        if ids.is_empty() {
            return Err(index + 1);
        }

        let end = rest.find(is_whitespace).unwrap_or(rest.len());
        let (word, after) = rest.split_at(end);
        let expiration = (is_timed && (is_permanent(word) || parse_duration(word).is_some()))
            .then(|| word.to_owned());
        let reason = if expiration.is_some() {
            trim(after)
        } else {
            rest
        };
        let reason = (!reason.is_empty()).then(|| reason.to_owned());
        entries.extend(ids.into_iter().map(|user_id| Entry {
            user_id,
            expiration: expiration.clone(),
            reason: reason.clone(),
        }));
    }

    Ok(entries)
}

/// Takes a mention or ID off the start of a line, with the spaces and commas after it.
fn take_person(text: &str) -> Option<(UserId, &str)> {
    let mention = text.strip_prefix("<@");
    let inner = mention.map_or(text, |inner| inner.strip_prefix('!').unwrap_or(inner));
    let end = inner.find(|character: char| !character.is_ascii_digit());
    let (id, rest) = inner.split_at(end.unwrap_or(inner.len()));
    if !(17..=20).contains(&id.len()) {
        return None;
    }

    let is_separator = |character| character == ',' || is_whitespace(character);
    let rest = if mention.is_some() {
        rest.strip_prefix('>')?
    } else if rest.is_empty() || rest.starts_with(|next| next == '<' || is_separator(next)) {
        rest
    } else {
        return None;
    };

    Some((id.parse().ok()?, rest.trim_start_matches(is_separator)))
}

/// Opens the form for a list of people.
pub async fn ask_for_list(
    app: &App,
    interaction: &Interaction,
    settings: &GuildSettings,
    name: &str,
) -> Result<Reply, Failure> {
    let (action, _) = find(name).ok_or_else(|| unknown(name))?;
    let member = &interaction.member;
    let channel_id = interaction.channel_id;
    let refusal = app.command_refusal(settings, member, channel_id, key(action));
    if let Some(refusal) = refusal.await? {
        return Ok(refusal);
    }

    app.discord
        .show_modal(interaction, &mass_form(name, action))
        .await?;

    Ok(Reply::none())
}

fn unknown(name: &str) -> Failure {
    Failure::Other(format!("there's no mass punishment \"{name}\""))
}

fn mass_form(name: &str, action: InfractionAction) -> Value {
    let (placeholder, description) = if is_timed(action) {
        (
            "123456789012345678 7d Advertising",
            format!(
                "User IDs, then a length if you want one, then the reason. Up to {LIMIT} people."
            ),
        )
    } else {
        (
            "123456789012345678 Advertising",
            format!("User IDs, then the reason. Up to {LIMIT} people."),
        )
    };

    json!({
        "custom_id": format!("{MASS_FORM}{name}"),
        "title": format!("{} several people", action.name()),
        "components": [{
            "type": 18,
            "label": "One line for each reason",
            "description": description,
            "component": {
                "type": 4,
                "custom_id": "list",
                "style": 2,
                "required": true,
                "max_length": 4_000,
                "placeholder": placeholder,
            },
        }],
    })
}

/// Punishes everyone a message names.
pub async fn punish_typed_list(
    app: &Arc<App>,
    message: &IncomingMessage,
    mut arguments: Arguments,
    settings: &Arc<GuildSettings>,
    name: &str,
) -> Result<Reply, Failure> {
    let Some(executor) = &message.member else {
        return Ok(Reply::none());
    };
    let list = arguments.rest().unwrap_or_default();
    let channel_id = Some(message.channel_id);
    punish_all(app, settings, name, &list, executor, channel_id).await
}

/// Punishes everyone on a list.
pub async fn punish_all(
    app: &Arc<App>,
    settings: &Arc<GuildSettings>,
    name: &str,
    list: &str,
    executor: &Arc<Member>,
    channel_id: Option<ChannelId>,
) -> Result<Reply, Failure> {
    let (action, done) = find(name).ok_or_else(|| unknown(name))?;
    let refusal = app.command_refusal(settings, executor, channel_id, key(action));
    if let Some(refusal) = refusal.await? {
        return Ok(refusal);
    }

    let mut variables = member_variables("executor", &app.cache, settings.id, executor);
    let entries = match read(list, is_timed(action)) {
        Ok(entries) => entries,
        Err(line) => {
            variables.extend(object!({ "line_number": line }));
            return settings.reply("mass_punishment.invalid_line", variables);
        }
    };

    let count = entries.len();
    if count == 0 {
        return settings.reply("mass_punishment.targets_required", variables);
    }
    if count > LIMIT {
        variables.extend(object!({ "target_count": count, "target_limit": LIMIT }));
        return settings.reply("mass_punishment.too_many", variables);
    }

    // Different people at once, but someone on several lines gets those in order.
    let mut people: Vec<(UserId, Vec<usize>)> = Vec::new();
    for (index, entry) in entries.iter().enumerate() {
        match people.iter_mut().find(|(id, _)| *id == entry.user_id) {
            Some((_, own)) => own.push(index),
            None => people.push((entry.user_id, vec![index])),
        }
    }

    let outcomes = join_all(people.into_iter().map(async |(_, own)| {
        let mut outcomes = Vec::new();
        for index in own {
            let entry = &entries[index];
            let punished = punish_one(app, settings, action, entry, executor).await;
            let punished = punished.unwrap_or_else(|failure| {
                let place = Place {
                    command: Some(name),
                    ..Place::member(settings.id, entry.user_id)
                };
                let operation = "Punish one person in a mass punishment.";
                app.report(&failure, operation, place);
                Err("failed".to_owned())
            });

            outcomes.push((index, punished));
        }

        outcomes
    }));

    let mut outcomes: Vec<_> = outcomes.await.into_iter().flatten().collect();
    outcomes.sort_by_key(|(index, _)| *index);

    let mut punished = Vec::new();
    let mut failed = Vec::new();
    for (index, outcome) in outcomes {
        let id = entries[index].user_id;
        let mention = format!("<@{id}>");
        match outcome {
            Ok(infraction) => punished.push(json!({
                "id": id,
                "mention": mention,
                "infraction_id": infraction.id,
                "reason": infraction.reason,
                "expires_timestamp": infraction.expires_at.map(seconds),
            })),
            Err(problem) => {
                failed.push(json!({ "id": id, "mention": mention, "problem": problem }));
            }
        }
    }

    variables.extend(object!({
        "mass_action": action.name(),
        "mass_action_done": done,
        "target_count": count,
        "punished_count": punished.len(),
        "failed_count": failed.len(),
        "punished_users": punished,
        "failed_users": failed,
    }));

    settings.reply("mass_punishment.done", variables)
}

/// Punishes one of them, or gets what kept that from happening.
async fn punish_one(
    app: &Arc<App>,
    settings: &Arc<GuildSettings>,
    action: InfractionAction,
    entry: &Entry,
    executor: &Arc<Member>,
) -> Result<Result<Infraction, String>, Failure> {
    let discord = &app.discord;
    let id = entry.user_id;
    let mut target = None;
    if action != InfractionAction::Unban {
        let member = discord.member(settings.id, id).await?;
        target = member.map(Person::Member);
    }

    if target.is_none() && matches!(action, InfractionAction::Ban | InfractionAction::Unban) {
        target = discord.user(id).await?.map(Person::User);
    }

    let Some(target) = target else {
        return Ok(Err("target_not_found".to_owned()));
    };

    let data = Punishment {
        reason: entry.reason.clone(),
        expiration: entry.expiration.clone(),
        ..Punishment::new(action, target, Arc::clone(executor))
    };
    let outcome = app.punish(settings, data).await?;

    Ok(outcome.infraction.ok_or_else(|| {
        let refusal = outcome.refusal.as_deref().unwrap_or_default();
        refusal.split('.').nth(1).unwrap_or("failed").to_owned()
    }))
}

// Clearing a member's infractions, once whoever asked confirms it.

/// The most infractions that can be asked for.
pub const MAX_CLEAR_COUNT: i64 = 1_000;

/// How the buttons' IDs start. The answer, the question and the member follow.
pub const CLEAR_BUTTONS: &str = "ci:";

/// What's asked to be cleared.
#[derive(Clone, Debug)]
pub struct ClearRequest {
    pub target: Person,
    /// None for all of them.
    pub count: Option<i64>,
    pub order: Order,
    /// Whether to end the latest mute or ban among them.
    pub undoes: bool,
    pub reason: Option<String>,
    pub executor: Arc<Member>,
}

/// A clear that waits to be confirmed.
pub struct PendingClear {
    request: ClearRequest,
    settings: Arc<GuildSettings>,
    /// How many the question said.
    asked: i64,
}

impl App {
    /// Asks whether to really clear a member's infractions.
    pub async fn ask_to_clear(
        self: &Arc<Self>,
        asker: Asker<'_>,
        settings: &Arc<GuildSettings>,
        request: ClearRequest,
    ) -> Result<Reply, Failure> {
        let executor = &request.executor;
        let mut variables = member_variables("executor", &self.cache, settings.id, executor);
        let reason = request.reason.as_deref().unwrap_or_default();
        if length(reason) > MAX_AUDIT_REASON_LENGTH {
            return settings.reply("clear_infractions.reason_too_long", variables);
        }

        let target_id = request.target.id();
        let total = self.count_infractions(settings.id, target_id).await?;
        if total == 0 {
            variables.extend(self.describe("target", settings.id, &request.target));
            return settings.reply("clear_infractions.none_found", variables);
        }

        let asked = request.count.map_or(total, |count| count.min(total));
        let variables = self.clear_variables(settings, &request, asked);
        let reply = settings.reply("clear_infractions.confirm", variables)?;
        let Some(Rendered::Ready { body, .. }) = reply.message else {
            return Ok(reply);
        };

        let id = asker.id();
        let button = |answer: &str| format!("{CLEAR_BUTTONS}{answer}:{id}:{target_id}");
        let row = confirm_row("Confirm", &button("confirm"), &button("cancel"));
        let body = repaint_responses::with_control_rows(body, vec![row]);
        let pending = PendingClear {
            request,
            settings: Arc::clone(settings),
            asked,
        };
        let prompts: fn(&App) -> &Prompts<PendingClear> = |app| &app.clears;
        self.ask(asker, prompts, pending, body, |app, pending| {
            let PendingClear {
                request,
                settings,
                asked,
            } = pending;
            let variables = app.clear_variables(settings, request, *asked);
            match settings.render("clear_infractions.expired", variables) {
                Ok(Rendered::Ready { body, .. }) => Some(body),
                _ => None,
            }
        })
        .await?;

        Ok(Reply::none())
    }

    /// Clears a member's infractions or leaves them, as a button says.
    pub async fn answer_clear(
        self: &Arc<Self>,
        interaction: &Interaction,
        settings: &Arc<GuildSettings>,
    ) -> Result<Reply, Failure> {
        let unreadable = || Failure::Other("the button can't be read".to_owned());
        let parts: Vec<_> = interaction.custom_id.split(':').collect();
        let [_, answer, id, target_id] = *parts else {
            return Err(unreadable());
        };

        let id: u64 = id.parse().map_err(|_| unreadable())?;
        let target_id: UserId = target_id.parse().map_err(|_| unreadable())?;
        let member = &interaction.member;

        let is_theirs = |pending: &PendingClear| pending.request.executor.id() == member.id();
        if self
            .clears
            .get(id)
            .is_some_and(|pending| !is_theirs(&pending))
        {
            let variables = member_variables("executor", &self.cache, settings.id, member);
            return settings.reply("clear_infractions.not_allowed", variables);
        }

        // Taken before anything else, so pressing twice can't clear twice.
        let pending = self.clears.take(id);
        self.discord.defer_update(interaction).await?;
        let Some(pending) = pending else {
            // After a restart, only the buttons still know about it.
            let request = ClearRequest {
                target: Person::User(self.known_user(target_id).await?),
                count: None,
                order: Order::Latest,
                undoes: false,
                reason: None,
                executor: Arc::clone(member),
            };

            let variables = self.clear_variables(settings, &request, 0);
            let reply = settings.reply("clear_infractions.expired", variables)?;

            return Ok(reply.with_rows(Vec::new()));
        };

        let request = ClearRequest {
            executor: Arc::clone(member),
            ..pending.request.clone()
        };
        let reply = if answer == "cancel" {
            let variables = self.clear_variables(settings, &request, pending.asked);
            settings.reply("clear_infractions.cancelled", variables)?
        } else {
            self.clear(settings, request).await?
        };

        Ok(reply.with_rows(Vec::new()))
    }

    async fn clear(
        self: &Arc<Self>,
        settings: &Arc<GuildSettings>,
        request: ClearRequest,
    ) -> Result<Reply, Failure> {
        let guild_id = settings.id;
        let target_id = request.target.id();
        let executor = &request.executor;

        // Read again now, so it covers what the member has at this moment.
        let mut found = self
            .infractions_of(guild_id, target_id, request.order, request.count)
            .await?;
        sort_newest_first(&mut found);
        let was_undone = request.undoes
            && self
                .undo_latest(settings, &found, executor, request.reason.as_deref())
                .await;
        let ids: Vec<_> = found.iter().map(|infraction| infraction.id).collect();
        let mut cleared = self.delete_infractions(guild_id, &ids).await?;
        sort_newest_first(&mut cleared);

        if !cleared.is_empty() {
            let note = was_undone.then(|| "The latest punishment was lifted".to_owned());
            self.audit.record(Event {
                target_id: Some(target_id),
                reason: request.reason.clone(),
                count: i32::try_from(cleared.len()).ok(),
                note,
                ..Event::new(
                    guild_id,
                    Action::InfractionsCleared,
                    Actor::moderator(executor.id()),
                )
            });
        }

        let executors = self
            .people(
                guild_id,
                cleared.iter().map(|infraction| infraction.executor_id),
            )
            .await?;

        let entries: Vec<_> = cleared
            .iter()
            .map(|infraction| self.cleared_entry(infraction, &executors[&infraction.executor_id]))
            .collect();
        let count = i64::try_from(cleared.len()).unwrap_or(i64::MAX);
        let mut variables = self.clear_variables(settings, &request, count);
        variables.extend(object!({
            "clear_punishment_undone": was_undone,
            "cleared_infractions": entries,
        }));

        if count > 0 {
            let app = Arc::clone(self);
            let own = Arc::clone(settings);
            let variables = variables.clone();
            self.follow_up(guild_id, target_id, async move {
                let change = ManagementNotification::Deletion;
                let key = "clear_infractions.user_notify";
                app.notify_changed(&own, target_id, change, key, variables.clone())
                    .await;
                let file = app.text_file(
                    &own,
                    "logging.clear_infractions_file",
                    variables.clone(),
                    format!("cleared-infractions-{target_id}.txt"),
                    "Render the file of a server log.",
                );

                let key = "logging.clear_infractions";
                app.send_log(&own, Category::Infractions, key, variables, &file)
                    .await;
            });
        }

        settings.reply("clear_infractions.done", variables)
    }

    /// Ends the latest mute or ban among infractions, and gets whether it did.
    async fn undo_latest(
        &self,
        settings: &GuildSettings,
        newest_first: &[Infraction],
        executor: &Member,
        reason: Option<&str>,
    ) -> bool {
        let mut infractions = newest_first.iter();
        let latest = infractions.find(|infraction| {
            matches!(
                infraction.action,
                InfractionAction::Mute | InfractionAction::Ban
            )
        });
        let Some(latest) = latest else {
            return false;
        };

        match self
            .undo_punishment(settings, latest, executor, reason)
            .await
        {
            Ok(undone) => undone == Undone::Lifted,
            Err(failure) => {
                let operation = "Could not undo a punishment while clearing infractions.";
                let place = Place::member(settings.id, latest.target_id);
                self.report(&failure, operation, place);
                false
            }
        }
    }

    fn clear_variables(
        &self,
        settings: &GuildSettings,
        request: &ClearRequest,
        count: i64,
    ) -> Object {
        let executor = &request.executor;
        let mut variables = member_variables("executor", &self.cache, settings.id, executor);
        variables.extend(self.describe("target", settings.id, &request.target));
        variables.extend(object!({
            "clear_reason": request.reason,
            "clear_count": count,
            "clear_requested_count": request.count,
            "clear_order": match request.order {
                Order::Latest => "latest",
                Order::Oldest => "oldest",
            },
            "clear_undoes_punishment": request.undoes,
            "clear_punishment_undone": false,
        }));

        variables
    }

    /// Describes a cleared infraction, also for a text file, where Discord's times don't show.
    fn cleared_entry(&self, infraction: &Infraction, executor: &Person) -> Object {
        let mut entry = self.list_entry(infraction, executor);
        for unused in [
            "title",
            "value",
            "log_url",
            "log_urls",
            "reason_truncated",
            "expires_in",
        ] {
            entry.shift_remove(unused);
        }

        let duration = entry.get("duration_ms").and_then(|length| length.as_f64());
        entry.extend(object!({
            "created_date": utc_date(infraction.created_at),
            "expires_date": infraction.expires_at.map(utc_date),
            "duration": duration.map(format_duration),
        }));

        entry
    }
}

fn sort_newest_first(infractions: &mut [Infraction]) {
    infractions
        .sort_by_key(|infraction| Reverse((infraction.created_at.as_millisecond(), infraction.id)));
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_who_a_form_is_about() {
        let one = "123456789012345678";
        let two = "223456789012345678";
        let ids = (one.parse().unwrap(), two.parse().ok());

        let read = |rest: &str| read_id(&format!("punish:{one}{rest}"));
        assert_eq!(read(""), Some((ids.0, None, false)));
        assert_eq!(read(":purge"), Some((ids.0, None, true)));
        assert_eq!(read(&format!(":{two}")), Some((ids.0, ids.1, false)));
        assert_eq!(read(&format!(":{two}:purge")), Some((ids.0, ids.1, true)));
        assert_eq!(read_id("punish:ada"), None);
    }

    #[test]
    fn reads_lists() {
        let entry = |id: u64, expiration: Option<&str>, reason: Option<&str>| Entry {
            user_id: UserId::new(id),
            expiration: expiration.map(str::to_owned),
            reason: reason.map(str::to_owned),
        };
        let one = 123456789012345678;
        let two = 223456789012345678;
        let list = format!("{one} Spamming  emotes\r\n\n <@!{one}>,<@{two}> <@{one}> 7d Ads ");
        assert_eq!(
            read(&list, true),
            Ok(vec![
                entry(one, None, Some("Spamming  emotes")),
                entry(one, Some("7d"), Some("Ads")),
                entry(two, Some("7d"), Some("Ads")),
            ])
        );

        let timed = format!("{one} perm");
        assert_eq!(read(&timed, true), Ok(vec![entry(one, Some("perm"), None)]));
        let untimed = vec![entry(one, None, Some("perm"))];
        assert_eq!(read(&timed, false), Ok(untimed));
        assert_eq!(read(&format!("{one}\nada Spam"), true), Err(2));
        assert_eq!(read(&format!("{one}a Spam"), true), Err(1));
        assert_eq!(read(" \n", true), Ok(Vec::new()));
    }
}
