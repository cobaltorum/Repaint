use std::sync::Arc;

use repaint_database::parse_record_id;
use repaint_text::trim;

use crate::{
    app::App,
    commands::REQUEST_BAN,
    lib::{
        ban_requests::{BUTTONS, DENY_FORM, REQUEST_FORM, Review, refuse_when_off},
        handling::{Component, CustomId, Failure, Interaction, Reply},
        settings::GuildSettings,
    },
};

pub const BAN_REQUEST_BUTTON: Component = Component {
    id: CustomId::StartsWith(BUTTONS),
    run: |app, interaction, settings| Box::pin(press(app, interaction, settings)),
};

async fn press(
    app: &Arc<App>,
    interaction: &Interaction,
    settings: &Arc<GuildSettings>,
) -> Result<Reply, Failure> {
    let read = interaction.custom_id.strip_prefix(BUTTONS);
    let read = read.and_then(|button| {
        let (review, id) = button.split_once(':')?;
        Some((Review::read(review)?, parse_record_id(id)?))
    });
    let unreadable = || Failure::Other("the button can't be read".to_owned());
    let (review, id) = read.ok_or_else(unreadable)?;
    app.answer_ban_request(interaction, settings, id, review)
        .await
}

pub const BAN_REQUEST_DENIAL: Component = Component {
    id: CustomId::StartsWith(DENY_FORM),
    run: |app, interaction, settings| Box::pin(deny(app, interaction, settings)),
};

async fn deny(
    app: &Arc<App>,
    interaction: &Interaction,
    settings: &Arc<GuildSettings>,
) -> Result<Reply, Failure> {
    if let Some(refusal) = refuse_when_off(settings, interaction.user())? {
        return Ok(refusal);
    }
    app.discord.defer_reply(interaction, true).await?;
    let id = interaction.custom_id.strip_prefix(DENY_FORM);
    let id = id.and_then(parse_record_id);
    let id = id.ok_or_else(|| Failure::Other("the form can't be read".to_owned()))?;
    let reason = interaction.field("reason");
    app.review_ban_request(settings, id, Review::Deny, &interaction.member, reason)
        .await
}

pub const BAN_REQUEST_FORM: Component = Component {
    id: CustomId::StartsWith(REQUEST_FORM),
    run: |app, interaction, settings| Box::pin(finish(app, interaction, settings)),
};

async fn finish(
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
