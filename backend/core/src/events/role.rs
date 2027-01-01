//! Logs roles that were created, changed or deleted.

use repaint_config::logging::ServerEvent;
use serde::Deserialize;

use super::read;
use crate::{
    app::App,
    lib::{
        cache::Change,
        handling::{Failure, Place},
        utils::{GuildId, RoleId},
    },
};

#[derive(Deserialize)]
struct Payload {
    guild_id: GuildId,
    /// Only there for a deleted one.
    role_id: Option<RoleId>,
}

pub async fn handle(
    app: &App,
    event: ServerEvent,
    data: &str,
    change: &Change,
) -> Result<(), Failure> {
    let Change::Role(changed) = change else {
        return Ok(());
    };
    let Payload { guild_id, role_id } = read(data)?;
    let role_id = role_id.or(changed.after.as_ref().map(|role| role.id));
    let Some(role_id) = role_id else {
        return Ok(());
    };
    if let Err(failure) = app.log_role(event, guild_id, role_id, changed).await {
        app.report(&failure, "Log a role's change.", Place::server(guild_id));
    }
    Ok(())
}
