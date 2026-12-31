//! Logs members who joined, left or changed.

use repaint_config::logging::MemberEvent;
use serde::Deserialize;

use super::read;
use crate::{
    app::App,
    cache::Change,
    handling::{Failure, Place},
    ids::{GuildId, UserId},
};

#[derive(Deserialize)]
struct Payload {
    guild_id: GuildId,
    user: Account,
}

#[derive(Deserialize)]
struct Account {
    id: UserId,
}

pub async fn handle(
    app: &App,
    event: MemberEvent,
    data: &str,
    change: &Change,
) -> Result<(), Failure> {
    let Change::Member(changed) = change else {
        return Ok(());
    };
    let Payload { guild_id, user } = read(data)?;
    if let Err(failure) = app.log_member(event, guild_id, user.id, changed).await {
        app.report(&failure, "Log a member's change.", Place::server(guild_id));
    }
    Ok(())
}
