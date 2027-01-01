use std::sync::Arc;

use repaint_database::{parse_record_id, tables::InfractionAction};
use repaint_responses::{ACTION_BUTTON_PREFIX, ACTION_SELECT_PREFIX, decode_action};

use crate::{
    app::App,
    commands::show_user_info,
    lib::{
        ban_requests,
        detection::CaseAction,
        handling::{Component, CustomId, Failure, Interaction, Reply},
        reports::{Part, Review, ReviewerAction},
        settings::GuildSettings,
    },
};

/// Buttons that servers put on their messages, for what Repaint does by itself.
pub const MESSAGE_ACTION_BUTTON: Component = Component {
    id: CustomId::StartsWith(ACTION_BUTTON_PREFIX),
    run: |app, interaction, settings| Box::pin(run(app, interaction, settings)),
};

/// The same, picked in a menu.
pub const MESSAGE_ACTION_MENU: Component = Component {
    id: CustomId::StartsWith(ACTION_SELECT_PREFIX),
    run: |app, interaction, settings| Box::pin(run(app, interaction, settings)),
};

async fn run(
    app: &Arc<App>,
    interaction: &Interaction,
    settings: &Arc<GuildSettings>,
) -> Result<Reply, Failure> {
    let chosen = match interaction.values.first() {
        Some(picked) => picked,
        None => &interaction.custom_id,
    };
    let unknown = || Failure::Other(format!("Repaint has no message action \"{chosen}\""));
    let (action, target) = decode_action(chosen).ok_or_else(unknown)?;

    if let Some(("case", chosen)) = action.id.split_once('.') {
        let action = CaseAction::read(chosen).ok_or_else(unknown)?;
        let id = parse_record_id(target).ok_or_else(unknown)?;
        return app.act_on_case(interaction, settings, id, action).await;
    }
    if let Some(("ban_request", review)) = action.id.split_once('.') {
        let review = ban_requests::Review::read(review).ok_or_else(unknown)?;
        let id = parse_record_id(target).ok_or_else(unknown)?;
        return app
            .answer_ban_request(interaction, settings, id, review)
            .await;
    }
    let action = match action.id {
        "report.resolve" => ReviewerAction::Review(Review::Resolve),
        "report.disregard" => ReviewerAction::Review(Review::Disregard),
        "report.delete_message" => ReviewerAction::Delete(Part::Original),
        "report.delete_reference" => ReviewerAction::Delete(Part::Reference),
        "report.warn" => ReviewerAction::Punish(InfractionAction::Warn),
        "report.mute" => ReviewerAction::Punish(InfractionAction::Mute),
        "report.kick" => ReviewerAction::Punish(InfractionAction::Kick),
        "report.ban" => ReviewerAction::Punish(InfractionAction::Ban),
        "message.dismiss" => {
            app.discord.defer_update(interaction).await?;
            // Others see the rest too, so those stay.
            if interaction.is_on_private_message {
                app.discord.delete_reply(interaction).await?;
            }
            return Ok(Reply::none());
        }
        "user.info" => {
            app.discord.defer_reply(interaction, true).await?;
            let viewer = &interaction.member;
            let id = match target {
                "" => viewer.id(),
                target => target.parse().map_err(|_| unknown())?,
            };
            return show_user_info(app, settings, id, Some(viewer)).await;
        }
        _ => return Err(unknown()),
    };
    let id = parse_record_id(target).ok_or_else(unknown)?;
    app.act_on_report(interaction, settings, id, action).await
}
