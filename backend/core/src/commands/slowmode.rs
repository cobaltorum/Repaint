use repaint_text::{format_duration, parse_duration};
use serde_json::json;
use twilight_model::{channel::ChannelType, guild::Permissions};

use crate::{
    app::App,
    cache::member::Member,
    handling::{Arguments, Command, Failure, IncomingMessage, Reply},
    ids::ChannelId,
    settings::GuildSettings,
    variables::object,
};

/// The longest slowmode Discord has, in seconds.
const LONGEST: f64 = 21_600.0;

pub const SLOWMODE: Command = Command {
    name: "slowmode",
    description: "View or change a text channel's slowmode.",
    examples: &["10s", "0 #general"],
    permissions: Some(Permissions::MANAGE_MESSAGES),
    options: Some(|| {
        json!([
            {
                "name": "time",
                "description":
                    "Duration such as 10s, +5s, or -5s. Use 0 to disable; omit to view.",
                "type": 3,
                "max_length": 64,
            },
            {
                "name": "channel",
                "description": "The text channel. Defaults to this channel.",
                "type": 7,
                "channel_types": [0],
            },
        ])
    }),
    on_interaction: |app, interaction, settings| {
        Box::pin(async move {
            let channel = interaction.picked("channel").or(interaction.channel_id);
            let time = interaction.text("time");
            slowmode(app, settings, channel, time, &interaction.member).await
        })
    },
    on_message: Some(|app, message, arguments, settings| {
        Box::pin(on_message(app, message, arguments, settings))
    }),
    ..Command::BASE
};

async fn on_message(
    app: &App,
    message: &IncomingMessage,
    mut arguments: Arguments,
    settings: &GuildSettings,
) -> Result<Reply, Failure> {
    let Some(executor) = &message.member else {
        return Ok(Reply::none());
    };
    let time = arguments.duration(true);
    let has_more = !arguments.is_finished();
    let channel = arguments.channel(&app.discord).await?;

    let is_unknown = has_more && channel.is_none();
    if (is_unknown && time.is_some()) || (channel.is_some() && !arguments.is_finished()) {
        return settings.reply("slowmode.invalid_channel", object!({}));
    }

    let channel = channel.map_or(message.channel_id, |channel| channel.id);
    // What's neither a time nor a channel was probably meant as a time.
    let time = time.or(is_unknown.then(String::new));
    slowmode(app, settings, Some(channel), time.as_deref(), executor).await
}

async fn slowmode(
    app: &App,
    settings: &GuildSettings,
    channel_id: Option<ChannelId>,
    time: Option<&str>,
    executor: &Member,
) -> Result<Reply, Failure> {
    let (cache, discord) = (&app.cache, &app.discord);
    let channel = match channel_id {
        Some(id) => discord.channel(settings.id, id).await.unwrap_or_default(),
        None => None,
    };
    let Some(channel) = channel.filter(|channel| has_messages(channel.kind)) else {
        return settings.reply("slowmode.invalid_channel", object!({}));
    };

    let current = f64::from(channel.rate_limit_per_user.unwrap_or_default());
    let answer = |key: &str, seconds: f64| {
        let variables = object!({
            "channel_id": channel.id,
            "channel_mention": format!("<#{}>", channel.id),
            "duration": if seconds == 0.0 {
                "0 seconds".to_owned()
            } else {
                format_duration(seconds * 1_000.0)
            },
        });
        settings.reply(key, variables)
    };
    let may_manage = |member: &Member| {
        let permissions = cache.channel_permissions(settings.id, channel.id, member);
        permissions.is_some_and(|permissions| permissions.contains(Permissions::MANAGE_CHANNELS))
    };

    if !may_manage(executor) {
        return answer("slowmode.permission_denied", current);
    }
    let Some(time) = time else {
        return answer("slowmode.current", current);
    };

    let change = time.chars().next().filter(|first| "+-".contains(*first));
    let Some(length) = parse_duration(if change.is_some() { &time[1..] } else { time }) else {
        return answer("slowmode.invalid_duration", current);
    };
    let seconds = (length / 1_000.0).floor();
    let wanted = match change {
        Some('+') => current + seconds,
        Some(_) => current - seconds,
        None => seconds,
    };
    let wanted = wanted.clamp(0.0, LONGEST);
    if wanted == current {
        return answer("slowmode.unchanged", wanted);
    }

    let myself = match cache.me() {
        Some(me) => discord
            .member(settings.id, me.user.id)
            .await
            .unwrap_or_default(),
        None => None,
    };
    // Repaint can't edit a channel it can't view, whatever its made-up permissions say.
    if channel.is_hidden() || !myself.is_some_and(|myself| may_manage(&myself)) {
        return answer("slowmode.bot_permission_denied", wanted);
    }

    let reason = format!(
        "Slowmode set by @{} ({})",
        executor.user.username,
        executor.id()
    );
    let changes = json!({ "rate_limit_per_user": wanted as u32 });
    let changed = discord.edit_channel(settings.id, channel.id, &changes, Some(&reason));
    if changed.await.is_err() {
        return answer("slowmode.update_failed", wanted);
    }
    let key = if wanted == 0.0 {
        "slowmode.disabled"
    } else {
        "slowmode.done"
    };
    answer(key, wanted)
}

fn has_messages(kind: ChannelType) -> bool {
    use ChannelType::*;
    matches!(
        kind,
        GuildText
            | GuildAnnouncement
            | GuildVoice
            | GuildStageVoice
            | AnnouncementThread
            | PublicThread
            | PrivateThread
    )
}
