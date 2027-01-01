use serde_json::{Value, json};
use twilight_model::guild::Permissions;

use crate::{
    app::App,
    arguments::Arguments,
    lib::{
        ban_requests::refuse_when_off,
        handling::{Command, Failure, IncomingMessage, Interaction, Reply},
        infractions::MAX_REASON_LENGTH,
        settings::GuildSettings,
        variables::user_variables,
    },
};

pub const REQUEST: Command = Command {
    name: "request",
    description: "Request a moderation action.",
    category: "Moderation",
    examples: &["ban @member 7d Repeated harassment"],
    permissions: Some(Permissions::MODERATE_MEMBERS),
    options: Some(options),
    on_interaction: |app, interaction, settings| {
        Box::pin(on_interaction(app, interaction, settings))
    },
    on_message: Some(|app, message, arguments, settings| {
        Box::pin(on_message(app, message, arguments, settings))
    }),
    ..Command::BASE
};

fn options() -> Value {
    json!([{
        "name": "ban",
        "type": 1,
        "description": "Request a ban for a user.",
        "options": [
            {
                "name": "target",
                "type": 6,
                "description": "The user to request a ban for.",
                "required": true,
            },
            {
                "name": "duration",
                "type": 3,
                "description": "The requested ban duration, or a permanent expiration.",
                "required": false,
            },
            {
                "name": "reason",
                "type": 3,
                "description": "The reason for the ban request.",
                "required": false,
                "min_length": 1,
                "max_length": MAX_REASON_LENGTH,
            },
        ],
    }])
}

async fn on_interaction(
    app: &App,
    interaction: &Interaction,
    settings: &GuildSettings,
) -> Result<Reply, Failure> {
    if let Some(refusal) = refuse_when_off(settings, interaction.user())? {
        return Ok(refusal);
    }
    let Some(target) = interaction.picked_user("target") else {
        return Ok(Reply::none());
    };

    let duration = interaction.text("duration");
    let reason = interaction.text("reason");

    app.request_ban(settings, target, &interaction.member, duration, reason)
        .await
}

async fn on_message(
    app: &App,
    message: &IncomingMessage,
    mut arguments: Arguments,
    settings: &GuildSettings,
) -> Result<Reply, Failure> {
    let Some(requester) = &message.member else {
        return Ok(Reply::none());
    };
    if let Some(refusal) = refuse_when_off(settings, &requester.user)? {
        return Ok(refusal);
    }

    let action = arguments.word().unwrap_or_default();
    if action.to_lowercase() != "ban" {
        return Ok(Reply::none());
    }

    let refuse = |key: &str| settings.reply(key, user_variables("requester", &requester.user));
    if arguments.is_finished() {
        return refuse("ban_request.target_required");
    }
    let Some(target) = arguments.user(&app.discord).await? else {
        return refuse("ban_request.target_not_found");
    };

    let duration = arguments.duration(false);
    let reason = arguments.rest();
    let duration = duration.as_deref();
    let reason = reason.as_deref();

    app.request_ban(settings, &target, requester, duration, reason)
        .await
}

pub const REQUEST_BAN: Command = Command {
    name: "Request Ban",
    description: "Request a ban for a user.",
    category: "Moderation",
    permissions: Some(Permissions::MODERATE_MEMBERS),
    answers_itself: true,
    on_interaction: |app, interaction, settings| {
        Box::pin(async move {
            if let Some(refusal) = refuse_when_off(settings, interaction.user())? {
                return Ok(refusal);
            }
            let Some(target) = interaction.target_user() else {
                return Ok(Reply::none());
            };
            app.open_ban_request_form(interaction, settings, target)
                .await
        })
    },
    ..Command::BASE
};
