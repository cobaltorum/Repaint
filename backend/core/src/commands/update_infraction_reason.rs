use std::sync::Arc;

use repaint_config::infractions::ManagementNotification;
use repaint_text::length;
use serde_json::json;
use twilight_model::guild::Permissions;

use crate::{
    app::App,
    cache::member::Member,
    handling::{Command, Failure, Reply},
    infractions::{MAX_REASON_LENGTH, infraction_variables, record_id_option},
    settings::GuildSettings,
    variables::{member_variables, object},
};

pub const UPDATE_INFRACTION_REASON: Command = Command {
    name: "update-infraction-reason",
    description: "Change the reason stored on an infraction, or on your last one.",
    category: "Moderation",
    examples: &["Updated reason", "123456789012345678 Updated reason"],
    permissions: Some(Permissions::MODERATE_MEMBERS),
    options: Some(|| {
        json!([
            {
                "name": "reason",
                "type": 3,
                "description": "The new infraction reason.",
                "required": true,
                "min_length": 1,
                "max_length": MAX_REASON_LENGTH,
            },
            record_id_option(
                "id",
                "The infraction ID to update. Defaults to your last infraction.",
                false
            ),
        ])
    }),
    on_interaction: |app, interaction, settings| {
        Box::pin(async move {
            let (id, reason) = (interaction.record_id("id"), interaction.text("reason"));
            update(app, settings, id, reason, &interaction.member).await
        })
    },
    on_message: Some(|app, message, mut arguments, settings| {
        Box::pin(async move {
            let Some(executor) = &message.member else {
                return Ok(Reply::none());
            };
            // A leading number is always the infraction's ID. When no reason follows, the reply
            // names it.
            let id = arguments.record_id();
            let reason = arguments.rest();
            update(app, settings, id, reason.as_deref(), executor).await
        })
    }),
    ..Command::BASE
};

async fn update(
    app: &Arc<App>,
    settings: &Arc<GuildSettings>,
    id: Option<i32>,
    reason: Option<&str>,
    executor: &Member,
) -> Result<Reply, Failure> {
    let mut variables = member_variables("executor", &app.cache, settings.id, executor);
    variables.extend(object!({ "infraction_id": id }));
    let Some(reason) = reason.filter(|reason| !reason.is_empty()) else {
        return settings.reply("update_infraction_reason.reason_required", variables);
    };
    if length(reason) > MAX_REASON_LENGTH {
        return settings.reply("update_infraction_reason.reason_too_long", variables);
    }
    let previous = app.infraction_or_latest(settings.id, id, executor.id());
    let Some(previous) = previous.await? else {
        let key = match id {
            Some(_) => "update_infraction_reason.not_found",
            None => "update_infraction_reason.id_required",
        };
        return settings.reply(key, variables);
    };
    let updated = app.set_infraction_reason(settings.id, previous.id, reason);
    let Some(updated) = updated.await? else {
        variables.extend(object!({ "infraction_id": previous.id }));
        return settings.reply("update_infraction_reason.not_found", variables);
    };

    let (target, _) = app.people_of(&updated).await?;
    variables.extend(app.describe("target", settings.id, &target));
    variables.extend(infraction_variables(&updated));
    variables.extend(object!({ "infraction_previous_reason": previous.reason }));
    app.follow_change(
        settings,
        &updated,
        ManagementNotification::ReasonUpdate,
        "update_infraction_reason",
        variables.clone(),
    );
    settings.reply("update_infraction_reason.done", variables)
}
