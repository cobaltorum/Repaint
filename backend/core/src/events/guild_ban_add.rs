use std::sync::Arc;

use serde::Deserialize;

use super::read;
use crate::{
    app::App,
    lib::{
        cache::User,
        handling::{Failure, Place},
        utils::GuildId,
    },
};

#[derive(Deserialize)]
struct Payload {
    guild_id: GuildId,
    user: User,
}

pub async fn handle(app: &Arc<App>, data: &str) -> Result<(), Failure> {
    let Payload { guild_id, user } = read(data)?;
    // A ban can delete messages that reports are about. The audit log says who gave it.
    app.deletions.observe_ban(guild_id, user.id, None);

    let settings = app.settings.guild(guild_id).await?;
    let (requests, reports) = tokio::join!(
        app.resolve_ban_requests(&settings, &user),
        app.resolve_reports(&settings, &user)
    );
    for failure in [requests, reports].into_iter().filter_map(Result::err) {
        let operation = "Close what was waiting about someone who was banned.";
        app.report(&failure, operation, Place::member(guild_id, user.id));
    }
    Ok(())
}
