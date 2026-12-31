use std::sync::Arc;

use repaint_text::trim;

use crate::{
    app::App,
    ban_requests::{REQUEST_FORM, refuse_when_off},
    commands::REQUEST_BAN,
    handling::{Component, CustomId, Failure, Interaction, Reply},
    settings::GuildSettings,
};

pub const BAN_REQUEST_FORM: Component = Component {
    id: CustomId::StartsWith(REQUEST_FORM),
    run: |app, interaction, settings| Box::pin(run(app, interaction, settings)),
};

async fn run(
    app: &Arc<App>,
    interaction: &Interaction,
    settings: &GuildSettings,
) -> Result<Reply, Failure> {
    if let Some(refusal) = refuse_when_off(settings, interaction.user())? {
        return Ok(refusal);
    }
    app.discord.defer_reply(interaction, true).await?;
    let requester = &interaction.member;
    // What they may do can have changed while the form was open.
    let channel_id = interaction.channel_id;
    let refusal = app.command_refusal(settings, requester, channel_id, REQUEST_BAN.name);
    if let Some(refusal) = refusal.await? {
        return Ok(refusal);
    }
    let id = interaction.custom_id.strip_prefix(REQUEST_FORM);
    let id = id.and_then(|id| id.parse().ok());
    let id = id.ok_or_else(|| Failure::Other("the form can't be read".to_owned()))?;
    let target = app.known_user(id).await?;
    let duration = interaction.field("duration").map(trim);
    let duration = duration.filter(|duration| !duration.is_empty());
    let reason = interaction.field("reason");
    app.request_ban(settings, &target, requester, duration, reason)
        .await
}
