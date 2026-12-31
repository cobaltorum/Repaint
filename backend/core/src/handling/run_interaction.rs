use std::{sync::Arc, time::Duration};

use repaint_responses::{Object, Rendered};
use serde_json::json;

use super::{AnyCommand, Failure, Interaction, Place, Reply, usage::RUNNING};
use crate::{
    app::App, discord::EPHEMERAL, ids::MessageId, settings::GuildSettings,
    variables::member_variables,
};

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
    let (app, interaction) = (Arc::clone(app), Arc::clone(interaction));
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
