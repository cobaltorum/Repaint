use std::sync::Arc;

use repaint_config::moderation::ManagementNotification;
use repaint_text::length;
use serde_json::json;
use twilight_model::guild::Permissions;

use crate::{
    app::App,
    lib::{
        audit_log::{Actor, Event},
        cache::Member,
        handling::{Command, Failure, Flag, Reply},
        infractions::{MAX_AUDIT_REASON_LENGTH, Undone, infraction_variables, record_id_option},
        settings::GuildSettings,
        variables::{member_variables, object},
    },
};

const UNDO: Flag = Flag::switch(&["undo-punishment", "undo", "u"]);

pub const DELETE_INFRACTION: Command = Command {
    name: "delete-infraction",
    description: "Delete a stored infraction.",
    category: "Moderation",
    examples: &["123456789012345678"],
    permissions: Some(Permissions::MANAGE_GUILD),
    options: Some(|| {
        json!([
            record_id_option("id", "The infraction ID to delete.", true),
            {
                "name": "reason",
                "type": 3,
                "description": "The audit-log reason for deleting the infraction.",
                "required": false,
                "min_length": 1,
                "max_length": MAX_AUDIT_REASON_LENGTH,
            },
            {
                "name": "undo-punishment",
                "type": 5,
                "description": "Undo the active Discord punishment before deletion.",
                "required": false,
            },
        ])
    }),
    flags: &[UNDO],
    on_interaction: |app, interaction, settings| {
        Box::pin(async move {
            let id = interaction.record_id("id");
            let undoes = interaction.is_on("undo-punishment").unwrap_or_default();
            let reason = interaction.text("reason");
            delete(app, settings, id, reason, undoes, &interaction.member).await
        })
    },
    on_message: Some(|app, message, mut arguments, settings| {
        Box::pin(async move {
            let Some(executor) = &message.member else {
                return Ok(Reply::none());
            };
            let id = arguments.record_id();
            let reason = arguments.rest();
            let undoes = arguments.has(UNDO.keys);
            delete(app, settings, id, reason.as_deref(), undoes, executor).await
        })
    }),
    ..Command::BASE
};

async fn delete(
    app: &Arc<App>,
    settings: &Arc<GuildSettings>,
    id: Option<i32>,
    reason: Option<&str>,
    undoes: bool,
    executor: &Member,
) -> Result<Reply, Failure> {
    let mut variables = member_variables("executor", &app.cache, settings.id, executor);
    let Some(id) = id else {
        return settings.reply("delete_infraction.id_required", variables);
    };

    variables.extend(object!({ "infraction_id": id }));
    if reason.is_some_and(|reason| length(reason) > MAX_AUDIT_REASON_LENGTH) {
        return settings.reply("delete_infraction.reason_too_long", variables);
    }
    let Some(infraction) = app.infraction(settings.id, id).await? else {
        return settings.reply("delete_infraction.not_found", variables);
    };

    let (target, _) = app.people_of(&infraction).await?;
    variables.extend(app.describe("target", settings.id, &target));
    variables.extend(infraction_variables(&infraction));
    variables.extend(object!({
        "infraction_deletion_reason": reason,
        "infraction_punishment_undone": false,
    }));
    let mut was_undone = false;
    if undoes {
        let undone = app.undo_punishment(settings, &infraction, executor, reason);
        match undone.await? {
            Undone::Replaced => {
                return settings.reply("delete_infraction.undo_replaced", variables);
            }
            Undone::MemberLeft => {
                return settings.reply("delete_infraction.undo_member_left", variables);
            }
            Undone::Lifted => was_undone = true,
            Undone::Unsupported => {}
        }
    }

    let Some(deleted) = app.delete_infractions(settings.id, &[id]).await?.pop() else {
        return settings.reply("delete_infraction.not_found", variables);
    };

    let actor = Actor::moderator(executor.id());
    let event = Event::deleted(&deleted, actor, was_undone, reason);
    app.audit.record(event);
    variables.extend(object!({ "infraction_punishment_undone": was_undone }));
    app.follow_change(
        settings,
        &deleted,
        ManagementNotification::Deletion,
        "delete_infraction",
        variables.clone(),
    );

    settings.reply("delete_infraction.done", variables)
}
