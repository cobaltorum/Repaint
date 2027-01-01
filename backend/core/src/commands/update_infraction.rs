use std::sync::Arc;

use repaint_config::{MAX_MUTE_DURATION, MIN_MUTE_DURATION, moderation::ManagementNotification};
use repaint_database::tables::InfractionAction;
use repaint_text::{is_permanent, length, parse_duration, trim};
use serde_json::json;
use twilight_model::guild::Permissions;

use crate::{
    app::App,
    lib::{
        cache::Member,
        handling::{Command, Failure, Reply},
        infractions::{
            Infraction, MAX_AUDIT_REASON_LENGTH, MAX_REASON_LENGTH, infraction_variables,
            record_id_option, until,
        },
        settings::GuildSettings,
        variables::{iso, member_variables, object, seconds},
    },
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
            let id = interaction.record_id("id");
            let reason = interaction.text("reason");
            update_reason(app, settings, id, reason, &interaction.member).await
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
            update_reason(app, settings, id, reason.as_deref(), executor).await
        })
    }),
    ..Command::BASE
};

async fn update_reason(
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

pub const UPDATE_INFRACTION_EXPIRATION: Command = Command {
    name: "update-infraction-expiration",
    description: "Change an infraction's expiration, or your last one's.",
    category: "Moderation",
    examples: &["7d", "123456789012345678 7d"],
    permissions: Some(Permissions::MODERATE_MEMBERS),
    options: Some(|| {
        json!([
            {
                "name": "expiration",
                "type": 3,
                "description": "The new duration or a permanent-duration keyword.",
                "required": true,
            },
            record_id_option(
                "id",
                "The infraction ID to update. Defaults to your last infraction.",
                false
            ),
            {
                "name": "reason",
                "type": 3,
                "description": "The audit-log reason for changing the punishment.",
                "required": false,
                "min_length": 1,
                "max_length": MAX_AUDIT_REASON_LENGTH,
            },
        ])
    }),
    on_interaction: |app, interaction, settings| {
        Box::pin(async move {
            let id = interaction.record_id("id");
            let expiration = interaction.text("expiration");
            let reason = interaction.text("reason");
            update_expiration(app, settings, id, expiration, reason, &interaction.member).await
        })
    },
    on_message: Some(|app, message, mut arguments, settings| {
        Box::pin(async move {
            let Some(executor) = &message.member else {
                return Ok(Reply::none());
            };

            // A leading number is always the infraction's ID. When nothing follows, the reply
            // names it.
            let id = arguments.record_id();
            let expiration = arguments.word();
            let reason = arguments.rest();
            let expiration = expiration.as_deref();
            let reason = reason.as_deref();

            update_expiration(app, settings, id, expiration, reason, executor).await
        })
    }),
    ..Command::BASE
};

async fn update_expiration(
    app: &Arc<App>,
    settings: &Arc<GuildSettings>,
    id: Option<i32>,
    expiration: Option<&str>,
    reason: Option<&str>,
    executor: &Member,
) -> Result<Reply, Failure> {
    let mut variables = member_variables("executor", &app.cache, settings.id, executor);
    variables.extend(object!({ "infraction_id": id }));
    let Some(expiration) = expiration.filter(|text| !text.is_empty()) else {
        return settings.reply(
            "update_infraction_expiration.expiration_required",
            variables,
        );
    };

    let found = app.infraction_or_latest(settings.id, id, executor.id());
    let Some(infraction) = found.await? else {
        let key = match id {
            Some(_) => "update_infraction_expiration.not_found",
            None => "update_infraction_expiration.id_required",
        };
        return settings.reply(key, variables);
    };

    variables.extend(object!({
        "infraction_id": infraction.id,
        "infraction_expiration_input": expiration,
    }));
    if reason.is_some_and(|reason| length(reason) > MAX_AUDIT_REASON_LENGTH) {
        return settings.reply("update_infraction_expiration.reason_too_long", variables);
    }

    let (target, _) = app.people_of(&infraction).await?;
    variables.extend(app.describe("target", settings.id, &target));
    variables.extend(infraction_variables(&infraction));
    let expires_at = match find_end(app, settings, &infraction, expiration).await? {
        Ok(expires_at) => expires_at,
        Err(problem) => {
            let key = format!("update_infraction_expiration.{problem}");
            return settings.reply(&key, variables);
        }
    };

    let previous = infraction.expires_at;
    let updated = app
        .set_infraction_expiration(settings, &infraction, expires_at, executor, reason)
        .await?;
    variables.extend(infraction_variables(&updated));
    let ended = previous.map(seconds);
    variables.extend(object!({
        "infraction_previous_expires_at": previous.map(iso),
        "infraction_previous_expires_timestamp": ended,
        "infraction_previous_expires_in": ended.map(|ended| format!("<t:{ended}:R>")),
        "infraction_update_reason": reason,
    }));
    app.follow_change(
        settings,
        &updated,
        ManagementNotification::ExpirationUpdate,
        "update_infraction_expiration",
        variables.clone(),
    );

    settings.reply("update_infraction_expiration.done", variables)
}

/// Works out an infraction's new end, or why it can't have that.
async fn find_end(
    app: &App,
    settings: &GuildSettings,
    infraction: &Infraction,
    expiration: &str,
) -> Result<Result<Option<jiff::Timestamp>, &'static str>, Failure> {
    let action = infraction.action;
    if !matches!(
        action,
        InfractionAction::Warn | InfractionAction::Mute | InfractionAction::Ban
    ) {
        return Ok(Err("unsupported"));
    }

    let duration = if is_permanent(trim(expiration)) {
        None
    } else {
        match parse_duration(expiration) {
            Some(duration) if duration > 0.0 => Some(duration),
            _ => return Ok(Err("invalid_expiration")),
        }
    };

    let allowed = MIN_MUTE_DURATION as f64..=MAX_MUTE_DURATION as f64;
    if action == InfractionAction::Mute
        && !duration.is_some_and(|duration| allowed.contains(&duration))
    {
        return Ok(Err("invalid_mute_expiration"));
    }

    if action != InfractionAction::Warn && !app.is_current_punishment(infraction).await? {
        return Ok(Err("punishment_inactive"));
    }

    let target_id = infraction.target_id;
    if action == InfractionAction::Mute {
        let member = app.discord.member(settings.id, target_id).await?;
        if !member.is_some_and(|member| member.is_timed_out()) {
            return Ok(Err("target_unavailable"));
        }
    }

    if action == InfractionAction::Ban && app.discord.ban(settings.id, target_id).await?.is_none() {
        return Ok(Err("punishment_inactive"));
    }

    Ok(match duration {
        Some(duration) => until(duration).map(Some).ok_or("invalid_expiration"),
        None => Ok(None),
    })
}
