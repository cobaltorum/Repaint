use std::sync::Arc;

use repaint_database::parse_record_id;

use crate::{
    app::App,
    ban_requests::{DENY_FORM, Review, refuse_when_off},
    handling::{Component, CustomId, Failure, Interaction, Reply},
    settings::GuildSettings,
};

pub const BAN_REQUEST_DENIAL: Component = Component {
    id: CustomId::StartsWith(DENY_FORM),
    run: |app, interaction, settings| Box::pin(run(app, interaction, settings)),
};

async fn run(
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
