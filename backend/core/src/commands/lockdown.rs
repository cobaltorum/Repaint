use std::sync::Arc;

use serde_json::{Value, json};
use twilight_model::guild::Permissions;

use crate::{
    app::App,
    lib::{
        cache::Member,
        handling::{Command, Failure, Flag, Replier, Reply},
        locks::{LockRequest, Lockdown, MAX_REASON_LENGTH, read_end},
        settings::GuildSettings,
        variables::member_variables,
    },
};

const SILENT: Flag = Flag::switch(&["silent", "s"]);
const SILENT_ANNOUNCEMENT: Flag = Flag::switch(&["silent-announcement", "sa"]);

pub const LOCKDOWN: Command = Command {
    name: "lockdown",
    description: "Lock or unlock every channel configured for lockdown at once.",
    examples: &[
        "start Raid in progress",
        "start 2h Raid in progress",
        "end --silent",
    ],
    permissions: Some(Permissions::MANAGE_CHANNELS),
    options: Some(options),
    flags: &[SILENT, SILENT_ANNOUNCEMENT],
    on_interaction: |app, interaction, settings| {
        Box::pin(async move {
            let Some(channel_id) = interaction.channel_id else {
                return Ok(Reply::none());
            };

            let is_on = |name| interaction.is_on(name).unwrap_or_default();
            let lockdown = Lockdown {
                is_start: interaction.subcommands != ["end"],
                channel_id,
                is_silent: is_on("silent"),
                has_announcement: !is_on("silent-announcement"),
            };

            let duration = interaction.text("duration");
            let reason = interaction.text("reason").map(str::to_owned);
            let executor = &interaction.member;
            let replier = Replier::to_interaction(app, settings, "lockdown", interaction);

            run(app, settings, lockdown, duration, reason, executor, replier).await
        })
    },
    on_message: Some(|app, message, mut arguments, settings| {
        Box::pin(async move {
            let action = arguments.word().unwrap_or_default().to_lowercase();
            let is_start = match action.as_str() {
                "start" => true,
                "end" => false,
                // The message may be for another bot with the same prefix.
                _ => return Ok(Reply::none()),
            };

            let Some(executor) = &message.member else {
                return Ok(Reply::none());
            };

            let lockdown = Lockdown {
                is_start,
                channel_id: message.channel_id,
                is_silent: arguments.has(SILENT.keys),
                has_announcement: !arguments.has(SILENT_ANNOUNCEMENT.keys),
            };

            let duration = if is_start {
                arguments.duration(false)
            } else {
                None
            };
            let duration = duration.as_deref();
            let reason = arguments.rest();
            let replier = Replier::to_message(app, settings, "lockdown", message);

            run(app, settings, lockdown, duration, reason, executor, replier).await
        })
    }),
    ..Command::BASE
};

fn options() -> Value {
    let shared = |doing: &str| {
        vec![
            json!({
                "name": "reason",
                "description": format!("The reason for {doing} the lockdown."),
                "type": 3,
                "max_length": MAX_REASON_LENGTH,
            }),
            json!({
                "name": "silent",
                "description": "Don't post a notification in each channel.",
                "type": 5,
            }),
            json!({
                "name": "silent-announcement",
                "description": "Don't post the announcement in this channel.",
                "type": 5,
            }),
        ]
    };

    let mut start = shared("starting");
    let duration = json!({
        "name": "duration",
        "description": "How long the lockdown lasts, such as 30m or 2h. Lasts until ended by \
                        default.",
        "type": 3,
        "max_length": 32,
    });

    start.insert(0, duration);

    json!([
        {
            "name": "start",
            "description": "Lock every channel configured for lockdown.",
            "type": 1,
            "options": start,
        },
        {
            "name": "end",
            "description": "Unlock every channel configured for lockdown.",
            "type": 1,
            "options": shared("ending"),
        },
    ])
}

async fn run(
    app: &Arc<App>,
    settings: &Arc<GuildSettings>,
    lockdown: Lockdown,
    duration: Option<&str>,
    reason: Option<String>,
    executor: &Arc<Member>,
    replier: Replier,
) -> Result<Reply, Failure> {
    // Without channels, that's said first, whatever else is wrong.
    let is_set_up = !settings.data.lockdown.lockdown_channels.is_empty();
    let expires_at = match read_end(duration) {
        Err(()) if is_set_up => {
            let variables = member_variables("executor", &app.cache, settings.id, executor);
            return settings.reply("lock.invalid_duration", variables);
        }
        expires_at => expires_at.unwrap_or_default(),
    };

    let request = LockRequest {
        executor: Arc::clone(executor),
        reason,
        expires_at,
    };

    app.run_lockdown(settings, lockdown, request, Some(replier))
        .await
}
