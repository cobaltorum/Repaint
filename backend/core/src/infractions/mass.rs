//! Punishing several people at once, each with their own reason.

use std::sync::Arc;

use futures_util::future::join_all;
use repaint_database::tables::InfractionAction;
use repaint_text::{is_permanent, is_whitespace, parse_duration, trim};
use serde_json::{Value, json};

use super::{Infraction, Person, Punishment, key};
use crate::{
    app::App,
    cache::member::Member,
    handling::{Arguments, Failure, IncomingMessage, Interaction, Place, Reply},
    ids::{ChannelId, UserId},
    settings::GuildSettings,
    variables::{member_variables, object, seconds},
};

/// The most people at once.
const LIMIT: usize = 10;

/// How the form's ID starts. The command's name follows.
pub const FORM: &str = "mass-punish:";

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
    let (member, channel_id) = (&interaction.member, interaction.channel_id);
    let refusal = app.command_refusal(settings, member, channel_id, key(action));
    if let Some(refusal) = refusal.await? {
        return Ok(refusal);
    }
    app.discord
        .show_modal(interaction, &form(name, action))
        .await?;
    Ok(Reply::none())
}

fn unknown(name: &str) -> Failure {
    Failure::Other(format!("there's no mass punishment \"{name}\""))
}

fn form(name: &str, action: InfractionAction) -> Value {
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
        "custom_id": format!("{FORM}{name}"),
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

    let (mut punished, mut failed) = (Vec::new(), Vec::new());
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
    let (discord, id) = (&app.discord, entry.user_id);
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_lists() {
        let entry = |id: u64, expiration: Option<&str>, reason: Option<&str>| Entry {
            user_id: UserId::new(id),
            expiration: expiration.map(str::to_owned),
            reason: reason.map(str::to_owned),
        };
        let (one, two) = (123456789012345678, 223456789012345678);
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
