use jiff::Timestamp;

use crate::{
    app::App,
    lib::{
        handling::{Command, Failure, Reply},
        settings::GuildSettings,
        variables::object,
    },
};

pub const PING: Command = Command {
    name: "ping",
    description: "Get the roundtrip latency and websocket heartbeat.",
    on_interaction: |app, interaction, settings| {
        Box::pin(async move { ping(app, settings, interaction.sent_at()) })
    },
    on_message: Some(|app, message, _, settings| {
        Box::pin(async move { ping(app, settings, message.sent_at()) })
    }),
    ..Command::BASE
};

fn ping(app: &App, settings: &GuildSettings, sent_at: i64) -> Result<Reply, Failure> {
    let roundtrip = (Timestamp::now().as_millisecond() - sent_at).max(0);
    settings.reply(
        "ping.done",
        object!({
            "heartbeat": app.pulse.latency(),
            "roundtrip": roundtrip.to_string(),
        }),
    )
}
