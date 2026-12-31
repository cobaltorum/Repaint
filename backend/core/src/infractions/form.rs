//! The form that punishes whoever a menu was opened on.

use std::sync::Arc;

use repaint_database::tables::InfractionAction;
use serde_json::{Value, json};

use super::{
    EvidenceFiles, MessageEvidence, PURGE_PERMISSIONS, Person, Punishment, PurgeRequest, key,
};
use crate::{
    app::App,
    cache::member::User,
    commands,
    handling::{Failure, Interaction, Reply},
    ids::{MessageId, UserId},
    purge::is_recent,
    settings::GuildSettings,
    variables::member_variables,
};

/// How the form's ID starts. Who it's about follows, then the message, then whether it asks for a
/// purge.
pub const FORM: &str = "punish:";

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
    let form = form(settings, target, message_id, can_purge);
    app.discord.show_modal(interaction, &form).await?;
    Ok(Reply::none())
}

fn form(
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

    let mut custom_id = format!("{FORM}{}", target.id);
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
        "title": cut(&format!("Punish {}", target.username), 45),
        "components": fields,
    })
}

/// Cuts text to what a form's title can have.
fn cut(text: &str, limit: usize) -> String {
    let units: Vec<u16> = text.encode_utf16().take(limit).collect();
    String::from_utf16_lossy(&units)
}

/// Who a form is about, from its ID.
fn read_id(custom_id: &str) -> Option<(UserId, Option<MessageId>, bool)> {
    let mut parts = custom_id.strip_prefix(FORM)?.split(':').peekable();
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
    let action = action.filter(|action| ACTIONS.contains(action));
    let action = action.ok_or_else(unreadable)?;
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_who_a_form_is_about() {
        let (one, two) = ("123456789012345678", "223456789012345678");
        let ids = (one.parse().unwrap(), two.parse().ok());
        let read = |rest: &str| read_id(&format!("punish:{one}{rest}"));
        assert_eq!(read(""), Some((ids.0, None, false)));
        assert_eq!(read(":purge"), Some((ids.0, None, true)));
        assert_eq!(read(&format!(":{two}")), Some((ids.0, ids.1, false)));
        assert_eq!(read(&format!(":{two}:purge")), Some((ids.0, ids.1, true)));
        assert_eq!(read_id("punish:ada"), None);
    }
}
