//! Logs channels and threads that were created, changed or deleted.

use repaint_config::logging::ServerEvent;

use super::{InServer, read};
use crate::{
    app::App,
    cache::Change,
    handling::{Failure, Place},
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
    if let Err(failure) = app.log_channel(event, guild_id, changed).await {
        app.report(&failure, "Log a channel's change.", Place::server(guild_id));
    }
    Ok(())
}
