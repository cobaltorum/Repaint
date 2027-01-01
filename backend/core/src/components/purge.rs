use std::sync::Arc;

use repaint_responses::{Kind, Rendered};

use crate::{
    app::App,
    commands::{PURGE_FROM_HERE, PURGE_USER_FROM_HERE},
    lib::{
        handling::{Component, CustomId, Failure, Interaction, Reply, delete_reply_later, hide},
        purge::{PURGE_BUTTONS, PURGE_FROM_BUTTONS, PurgeOrder},
        settings::GuildSettings,
        utils::{MessageId, UserId},
        variables::member_variables,
    },
};

pub const PURGE_BUTTON: Component = Component {
    id: CustomId::StartsWith(PURGE_BUTTONS),
    run: |app, interaction, settings| Box::pin(confirm(app, interaction, settings)),
};

async fn confirm(
    app: &Arc<App>,
    interaction: &Arc<Interaction>,
    settings: &Arc<GuildSettings>,
) -> Result<Reply, Failure> {
    let unreadable = || Failure::Other("the button can't be read".to_owned());
    let parts: Vec<_> = interaction.custom_id.split(':').collect();
    let [_, answer, id] = *parts else {
        return Err(unreadable());
    };
    let id: u64 = id.parse().map_err(|_| unreadable())?;
    let member = &interaction.member;
    let variables = member_variables("executor", &app.cache, settings.id, member);
    let prompts = &app.purging.prompts;
    let pending = prompts.get(id);
    if pending.is_some_and(|order| order.executor.id() != member.id()) {
        return settings.reply("purge.not_allowed", variables);
    }
    // Taken before anything else, so pressing twice can't purge twice.
    let pending = prompts.take(id);
    let was_answered = pending.is_none() && prompts.was_answered(id);
    app.discord.defer_update(interaction).await?;
    if was_answered {
        return Ok(Reply::none());
    }

    let reply = match pending {
        // After a restart, only the buttons still know about it.
        None => settings.reply("purge.expired", variables)?,
        Some(_) if answer != "confirm" => settings.reply("purge.cancelled", variables)?,
        Some(order) => {
            let order = PurgeOrder {
                executor: Arc::clone(member),
                settings: Arc::clone(settings),
                ..(*order).clone()
            };
            app.run_purge(&order).await?
        }
    };
    // Only errors go on their own after a button, but the command's replies can be set to.
    if !matches!(reply.kind, Kind::Error)
        && let Some(after) = settings.delete_reply_after("purge", Kind::Normal)
    {
        delete_reply_later(app, interaction, None, after);
    }
    Ok(reply.with_rows(Vec::new()))
}

pub const PURGE_FROM_BUTTON: Component = Component {
    id: CustomId::StartsWith(PURGE_FROM_BUTTONS),
    run: |app, interaction, settings| Box::pin(choose(app, interaction, settings)),
};

/// Reads whether it's confirmed, and which messages it's about.
fn read(custom_id: &str) -> Option<(bool, MessageId, MessageId, Option<UserId>)> {
    let mut parts = custom_id.split(':').skip(1);
    let is_confirmed = parts.next()? == "confirm";
    let from_id = parts.next()?.parse().ok()?;
    let before_id = parts.next()?.parse().ok()?;
    let user_id = parts.next().map(str::parse).transpose().ok()?;
    Some((is_confirmed, from_id, before_id, user_id))
}

async fn choose(
    app: &Arc<App>,
    interaction: &Arc<Interaction>,
    settings: &Arc<GuildSettings>,
) -> Result<Reply, Failure> {
    let read = read(&interaction.custom_id);
    let read = read.ok_or_else(|| Failure::Other("the button can't be read".to_owned()))?;
    let (is_confirmed, from_id, before_id, user_id) = read;
    app.discord.defer_update(interaction).await?;
    if is_confirmed && let Some(channel_id) = interaction.channel_id {
        let command = match user_id {
            Some(_) => PURGE_USER_FROM_HERE.name,
            None => PURGE_FROM_HERE.name,
        };
        let executor = &interaction.member;
        let refusal = app.command_refusal(settings, executor, Some(channel_id), command);
        let reply = match refusal.await? {
            Some(refusal) => refusal,
            None => {
                let order = PurgeOrder::from_message(
                    settings, executor, channel_id, from_id, before_id, user_id,
                );
                app.run_purge(&order).await?
            }
        };
        if let Some(Rendered::Ready { mut body, .. }) = reply.message {
            hide(&mut body);
            app.discord.follow_up(interaction, &body, &[]).await?;
        }
    }
    let _ = app.discord.delete_reply(interaction).await;
    Ok(Reply::none())
}
