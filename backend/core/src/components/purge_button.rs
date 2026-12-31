use std::sync::Arc;

use repaint_responses::Kind;

use crate::{
    app::App,
    handling::{Component, CustomId, Failure, Interaction, Reply, delete_reply_later},
    purge::{PURGE_BUTTONS, PurgeOrder},
    settings::GuildSettings,
    variables::member_variables,
};

pub const PURGE_BUTTON: Component = Component {
    id: CustomId::StartsWith(PURGE_BUTTONS),
    run: |app, interaction, settings| Box::pin(answer(app, interaction, settings)),
};

async fn answer(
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
