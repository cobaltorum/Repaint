use std::sync::Arc;

use repaint_database::parse_record_id;

use crate::{
    app::App,
    commands::show_user_info,
    handling::{Component, CustomId, Failure, Interaction, Reply},
    reports::{ACTIONS_MENU, ReviewerAction, refuse_when_off},
    settings::GuildSettings,
};

pub const REPORT_MENU: Component = Component {
    id: CustomId::StartsWith(ACTIONS_MENU),
    run: |app, interaction, settings| Box::pin(run(app, interaction, settings)),
};

async fn run(
    app: &Arc<App>,
    interaction: &Interaction,
    settings: &Arc<GuildSettings>,
) -> Result<Reply, Failure> {
    let unreadable = || Failure::Other("the menu can't be read".to_owned());
    let id = interaction.custom_id.strip_prefix(ACTIONS_MENU);
    let id = id.and_then(parse_record_id).ok_or_else(unreadable)?;
    let picked = interaction.values.first().ok_or_else(unreadable)?;
    if let Some(user_id) = picked.strip_prefix("info:") {
        let user_id = user_id.parse().map_err(|_| unreadable())?;
        if let Some(refusal) = refuse_when_off(settings, interaction.user())? {
            return Ok(refusal);
        }
        app.discord.defer_reply(interaction, true).await?;
        return show_user_info(app, settings, user_id, Some(&interaction.member)).await;
    }
    let action = ReviewerAction::read(picked).ok_or_else(unreadable)?;
    app.act_on_report(interaction, settings, id, action).await
}
