use std::sync::Arc;

use repaint_responses::Rendered;

use crate::{
    app::App,
    commands::{PURGE_FROM_HERE, PURGE_USER_FROM_HERE},
    handling::{Component, CustomId, Failure, Interaction, Reply, hide},
    ids::{MessageId, UserId},
    purge::{PURGE_FROM_BUTTONS, PurgeOrder},
    settings::GuildSettings,
};

pub const PURGE_FROM_BUTTON: Component = Component {
    id: CustomId::StartsWith(PURGE_FROM_BUTTONS),
    run: |app, interaction, settings| Box::pin(answer(app, interaction, settings)),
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

async fn answer(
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
