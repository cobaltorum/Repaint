//! Checks and logs members who joined, left or changed.

use std::sync::Arc;

use repaint_config::logging::MemberEvent;
use serde::Deserialize;

use super::read;
use crate::{
    app::App,
    lib::{
        cache::{Change, Changed, Member},
        handling::{Failure, Place},
        utils::{GuildId, UserId},
    },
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
    app: &Arc<App>,
    event: MemberEvent,
    data: &str,
    change: &Change,
) -> Result<(), Failure> {
    let Change::Member(changed) = change else {
        return Ok(());
    };
    let Payload { guild_id, user } = read(data)?;
    // Whoever has to go goes at once, without waiting for the log.
    let (logged, checked) = tokio::join!(
        app.log_member(event, guild_id, user.id, changed),
        check(app, event, guild_id, changed)
    );
    if let Err(failure) = logged {
        app.report(&failure, "Log a member's change.", Place::server(guild_id));
    }
    if let Err(failure) = checked {
        app.report(&failure, "Check a member.", Place::server(guild_id));
    }
    Ok(())
}

async fn check(
    app: &Arc<App>,
    event: MemberEvent,
    guild_id: GuildId,
    changed: &Changed<Member>,
) -> Result<(), Failure> {
    let Some(member) = &changed.after else {
        return Ok(());
    };
    let is_renamed = || {
        let before = changed.before.as_ref();
        before.is_none_or(|before| before.display_name() != member.display_name())
    };
    match event {
        MemberEvent::Join => {}
        MemberEvent::Update if is_renamed() => {}
        _ => return Ok(()),
    }
    let settings = app.settings.guild(guild_id).await?;
    if matches!(event, MemberEvent::Join) && app.screen_join(&settings, member).await {
        return Ok(());
    }
    app.check_name(&settings, member).await
}
