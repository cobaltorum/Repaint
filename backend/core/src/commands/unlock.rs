use std::sync::Arc;

use serde_json::json;
use twilight_model::guild::Permissions;

use crate::{
    app::App,
    audit_log::{Action, Event},
    cache::member::Member,
    handling::{Command, Failure, Reply},
    ids::ChannelId,
    locks::{LockRequest, MAX_REASON_LENGTH, Outcome, channel_option},
    settings::GuildSettings,
    variables::object,
};

pub const UNLOCK: Command = Command {
    name: "unlock",
    description: "Unlock a channel, restoring the permissions its lock removed.",
    examples: &["", "#general Raid is over"],
    permissions: Some(Permissions::MANAGE_MESSAGES),
    options: Some(|| {
        json!([
            channel_option("The channel to unlock. Defaults to this channel."),
            {
                "name": "reason",
                "description": "The reason for unlocking the channel.",
                "type": 3,
                "max_length": MAX_REASON_LENGTH,
            },
        ])
    }),
    on_interaction: |app, interaction, settings| {
        Box::pin(async move {
            let channel_id = interaction.picked("channel").or(interaction.channel_id);
            let reason = interaction.text("reason").map(str::to_owned);
            unlock(app, settings, channel_id, reason, &interaction.member).await
        })
    },
    on_message: Some(|app, message, mut arguments, settings| {
        Box::pin(async move {
            let Some(executor) = &message.member else {
                return Ok(Reply::none());
            };
            let channel = arguments.channel(&app.discord).await?;
            let channel_id = channel.map_or(message.channel_id, |channel| channel.id);
            unlock(app, settings, Some(channel_id), arguments.rest(), executor).await
        })
    }),
    ..Command::BASE
};

async fn unlock(
    app: &App,
    settings: &GuildSettings,
    channel_id: Option<ChannelId>,
    reason: Option<String>,
    executor: &Arc<Member>,
) -> Result<Reply, Failure> {
    let request = LockRequest {
        executor: Arc::clone(executor),
        reason,
        expires_at: None,
    };
    if let Some(refusal) = app.refuse_lock_reason(settings, &request)? {
        return Ok(refusal);
    }
    let channel = match channel_id {
        Some(id) => app.lockable_channel(settings.id, id).await,
        None => None,
    };
    let Some(channel) = channel else {
        return settings.reply("lock.invalid_channel", object!({}));
    };

    let mut variables = app.lock_variables(settings, channel.id, &request);
    let key = match app.unlock_channel(settings, &channel, &request).await? {
        Outcome::Changed => {
            app.audit.record(Event {
                channel_id: Some(channel.id),
                reason: request.reason,
                ..Event::new(
                    settings.id,
                    Action::ChannelUnlocked,
                    app.actor(executor.id()),
                )
            });
            let message = settings.render("unlock.notification", variables.clone())?;
            app.notify_locked(settings.id, &channel, message).await;
            "unlock.done"
        }
        Outcome::Unchanged => "unlock.not_locked",
        Outcome::MissingPermission(name) => {
            variables.extend(object!({ "permission_name": name }));
            "lock.bot_permission"
        }
        Outcome::Lockout | Outcome::Failed => "unlock.failed",
    };
    settings.reply(key, variables)
}
