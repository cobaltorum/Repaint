//! Messages that were deleted, one at a time or together.

use std::sync::Arc;

use jiff::Timestamp;
use serde::Deserialize;

use super::read;
use crate::{
    app::App,
    lib::{
        handling::{Failure, Place},
        utils::{ChannelId, GuildId, MessageId},
    },
};

#[derive(Deserialize)]
struct Payload {
    guild_id: Option<GuildId>,
    channel_id: ChannelId,
    id: Option<MessageId>,
    /// Those that were deleted together.
    #[serde(default)]
    ids: Vec<MessageId>,
}

pub async fn handle(app: &Arc<App>, data: &str) -> Result<(), Failure> {
    let payload: Payload = read(data)?;
    let (Some(guild_id), channel_id) = (payload.guild_id, payload.channel_id) else {
        return Ok(());
    };

    let is_bulk = payload.id.is_none();
    let ids = payload.id.map_or(payload.ids, |id| vec![id]);

    app.forget_scanned(channel_id, &ids);

    let own = Arc::clone(app);
    let deleted = ids.clone();
    app.tasks.spawn(async move {
        let result = own.evidence_messages_deleted(guild_id, &deleted).await;
        if let Err(failure) = result {
            let operation = "Delete a deleted message's evidence.";
            own.report(&failure, operation, Place::server(guild_id));
        }
    });

    // Finding out who did it takes a while, so nothing waits for that. Repaint's own count too.
    let own = Arc::clone(app);
    let deleted = ids.clone();
    app.tasks.spawn(async move {
        let result = own
            .reported_messages_deleted(guild_id, channel_id, &deleted, is_bulk)
            .await;
        if let Err(failure) = result {
            let operation = "Mark a reported message as deleted.";
            own.report(&failure, operation, Place::server(guild_id));
        }
    });

    let own = Arc::clone(app);
    let deleted = ids.clone();
    app.tasks.spawn(async move {
        if let Err(failure) = own.show_deleted_messages(guild_id, &deleted).await {
            let operation = "Could not update AI Auto Moderation alerts after a deletion.";
            own.report(&failure, operation, Place::server(guild_id));
        }
    });

    let at = Timestamp::now().as_millisecond();
    let ids = app.deletions.without_own(&ids).await;
    if ids.is_empty() {
        return Ok(());
    }

    let own = Arc::clone(app);
    let deleted = ids.clone();
    app.tasks.spawn(async move {
        let noted = own.note_outside_deletions(guild_id, channel_id, &deleted, is_bulk, at);
        if let Err(failure) = noted.await {
            let operation = "Could not record who deleted flagged messages.";
            own.report(&failure, operation, Place::server(guild_id));
        }
    });
    let log = async {
        match *ids {
            [id] if !is_bulk => app.log_deleted_message(guild_id, channel_id, id).await,
            _ => app.log_deleted_messages(guild_id, channel_id, &ids).await,
        }
    };

    let mark = async { Ok(app.messages.mark_deleted(guild_id, &ids).await?) };
    let (logged, marked) = tokio::join!(log, mark);
    for failure in [logged, marked].into_iter().filter_map(Result::err) {
        app.report(&failure, "Log deleted messages.", Place::server(guild_id));
    }

    Ok(())
}
