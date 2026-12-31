//! What the commands that punish someone have in common.

use std::sync::Arc;

use repaint_database::tables::InfractionAction;
use serde_json::{Value, json};

use super::{
    EVIDENCE_FLAG, EvidenceFiles, FILES_FLAG, NO_FILES_FLAG, PURGE_FLAG, Person, Punishment,
    evidence_option, file_option, key,
    purge::{PurgeRequest, purge_option},
};
use crate::{
    app::App,
    handling::{Arguments, Failure, Flag, IncomingMessage, Interaction, Reply},
    settings::GuildSettings,
    variables::member_variables,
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
    let words = interaction.text("evidence").unwrap_or_default();
    let words = words.split_whitespace();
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
