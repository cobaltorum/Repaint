use std::{sync::Arc, time::Duration};

use repaint_responses::{Object, Rendered};
use repaint_text::{is_whitespace, trim};
use serde_json::json;
use twilight_model::guild::Permissions;

use super::{
    AnyCommand, Arguments, ChannelRefusal, Failure, IncomingMessage, Place, Reply,
    run_interaction::report_follow_up, usage::RUNNING,
};
use crate::{
    app::App,
    ids::{ChannelId, MessageId, UserId},
    settings::GuildSettings,
    variables::member_variables,
};

/// What Repaint needs in a channel to answer there.
const NEEDED: Permissions = Permissions::SEND_MESSAGES.union(Permissions::EMBED_LINKS);

/// Runs the command a message is, if it's one, and answers it.
pub async fn run_message(
    app: &Arc<App>,
    message: &IncomingMessage,
    settings: &Arc<GuildSettings>,
) -> Result<(), Failure> {
    let (Some(channel), Some(me)) = (
        app.cache.channel(message.guild_id, message.channel_id),
        app.cache.me(),
    ) else {
        return Ok(());
    };
    let Some(content) = after_prefix(&message.content, settings, me.user.id) else {
        return Ok(());
    };

    // A line break counts too: a mass punishment's list can start on the next line.
    let content = trim(content);
    let (name, parameters) = content.split_once(is_whitespace).unwrap_or((content, ""));
    let Some(command) = settings.find_typed(name) else {
        return Ok(());
    };
    // Nothing is said when it's off, since the message may be for another bot with the same
    // prefix.
    let name = command.name();
    let Some(member) = message.member.as_ref() else {
        return Ok(());
    };
    if !command.can_be_typed() || !settings.data.is_command_on(name) {
        return Ok(());
    }

    let myself = app.discord.member(message.guild_id, me.user.id).await;
    let may_answer = myself.ok().flatten().is_some_and(|myself| {
        let permissions = app
            .cache
            .channel_permissions(message.guild_id, channel.id, &myself);
        permissions.is_some_and(|permissions| permissions.contains(NEEDED))
    });
    if !may_answer {
        return Ok(());
    }

    let refusal = if !app.may_use(settings, member, &command).await? {
        Some("command.permission_denied")
    } else {
        let refusal = app.refusal_in(settings, member, &channel, &command).await?;
        refusal.map(|refusal| match refusal {
            ChannelRefusal::Server => "command.server_permission_denied",
            ChannelRefusal::Channel => "command.channel_permission_denied",
            ChannelRefusal::OneCommand => "command.disabled_in_channel",
            ChannelRefusal::AllCommands => "command.all_disabled_in_channel",
        })
    };

    let mut is_input_deleted = false;
    let reply = if let Some(key) = refusal {
        let mut variables = member_variables("executor", &app.cache, settings.id, member);
        variables.insert("command_name".to_owned(), name.into());
        if key != "command.permission_denied" {
            variables.insert("channel_id".to_owned(), channel.id.to_string().into());
            variables.insert("channel_name".to_owned(), json!(channel.name));
            variables.insert(
                "channel_mention".to_owned(),
                json!(format!("<#{}>", channel.id)),
            );
        }
        settings.reply(key, variables)?
    } else {
        if let Some(after) = settings.delete_input_after(name) {
            is_input_deleted = true;
            if after <= 0 {
                let _ = app
                    .discord
                    .delete_message(channel.id, message.id, None)
                    .await;
            } else {
                delete_later(app, channel.id, message.id, after);
            }
        }

        let parameters = trim(parameters);
        let run = async {
            match &command {
                AnyCommand::BuiltIn(command) => {
                    let Some(run) = command.on_message else {
                        return Ok(Reply::none());
                    };
                    let arguments = Arguments::new(settings.id, parameters, command.flags);
                    run(app, message, arguments, settings).await
                }
                AnyCommand::Custom(command) => {
                    let done = command.run_typed(app, message, parameters, settings);
                    done.await.map(|()| Reply::none())
                }
            }
        };
        RUNNING
            .scope((command.clone(), true), run)
            .await
            .unwrap_or_else(|failure| {
                let place = Place {
                    guild_id: Some(settings.id),
                    channel_id: Some(channel.id),
                    command: Some(name),
                    ..Place::default()
                };
                let operation = "An error occurred while executing a command from a message.";
                app.report(&failure, operation, place).reply("command")
            })
    };

    // A reply to a message that's about to go would show that the original was deleted.
    let answer = |mut body: Object| {
        if !is_input_deleted {
            let reference = json!({ "message_id": message.id, "fail_if_not_exists": false });
            body.insert("message_reference".to_owned(), reference);
        }
        body
    };
    match reply.message {
        None => return Ok(()),
        Some(Rendered::Ready { body, .. }) => {
            let (discord, body) = (&app.discord, answer(body));
            let sent = discord
                .create_message(channel.id, &body, &reply.files)
                .await?;
            if let Some(after) = settings.delete_reply_after(name, reply.kind) {
                delete_later(app, sent.channel_id, sent.id, after);
            }
        }
        Some(_) => {}
    }

    if let Some(follow_up) = reply.follow_up {
        let sent = async {
            if let Some(Rendered::Ready { body, .. }) = follow_up.await? {
                let discord = &app.discord;
                discord
                    .create_message(channel.id, &answer(body), &[])
                    .await?;
            }
            Ok(())
        };
        if let Err(failure) = sent.await {
            report_follow_up(app, &failure, settings);
        }
    }
    Ok(())
}

/// Takes the prefix off a message, or gets none when it doesn't start with one.
fn after_prefix<'a>(content: &'a str, settings: &GuildSettings, me: UserId) -> Option<&'a str> {
    let commands = &settings.data.commands;
    if !commands.disable_mention_prefix {
        let mentions = [format!("<@{me}>"), format!("<@!{me}>")];
        let rest = mentions
            .iter()
            .find_map(|mention| content.strip_prefix(mention.as_str()));
        if let Some(rest) = rest.filter(|rest| rest.is_empty() || rest.starts_with(is_whitespace)) {
            return Some(rest);
        }
    }

    let matching = commands
        .prefixes
        .iter()
        .filter(|prefix| content.starts_with(prefix.as_str()));
    let longest = matching.max_by_key(|prefix| prefix.len())?;
    Some(&content[longest.len()..])
}

pub(super) fn delete_later(app: &Arc<App>, channel_id: ChannelId, id: MessageId, after: i64) {
    let app = Arc::clone(app);
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(after.max(0) as u64)).await;
        let _ = app.discord.delete_message(channel_id, id, None).await;
    });
}
