//! Logs channels and threads that were created, changed or deleted.

use repaint_config::logging::ServerEvent;

use super::{InServer, read};
use crate::{
    app::App,
    lib::{
        cache::Change,
        handling::{Failure, Place},
    },
};

pub async fn handle(
    app: &App,
    event: ServerEvent,
    data: &str,
    change: &Change,
) -> Result<(), Failure> {
    let Change::Channel(changed) = change else {
        return Ok(());
    };
    let InServer { guild_id } = read(data)?;
    if event == ServerEvent::Update
        && let Some(channel) = &changed.after
        && let Err(failure) = app.slowmode_changed(channel).await
    {
        let place = Place {
            channel_id: Some(channel.id),
            ..Place::server(guild_id)
        };
        app.report(
            &failure,
            "Release an adaptive slowmode changed by hand.",
            place,
        );
    }
    if let Err(failure) = app.log_channel(event, guild_id, changed).await {
        app.report(&failure, "Log a channel's change.", Place::server(guild_id));
    }
    if event == ServerEvent::Delete
        && let Some(channel) = &changed.before
        && let Err(failure) = app.forget_locks(channel.id).await
    {
        let operation = "Forget the locks of a deleted channel.";
        app.report(&failure, operation, Place::server(guild_id));
    }
    Ok(())
}
