//! What happens when Discord says that something happened, one file for each event.

mod audit_log_entry_create;
mod auto_moderation_execution;
mod channel;
mod guild_ban_add;
mod guild_create;
mod interaction_create;
mod member;
mod message_create;
mod message_delete;
mod message_reaction_add;
mod message_update;
mod presence_update;
mod role;
mod thread_create;

use std::sync::Arc;

use repaint_config::guild::{MemberEvent, ServerEvent};
use serde::{Deserialize, de::DeserializeOwned};
use tokio::{sync::mpsc, task::JoinSet};

use crate::{
    app::App,
    lib::{
        gateway::{CAUGHT_UP, Event},
        handling::{Failure, Place},
        utils::GuildId,
    },
};

/// Handles events as they arrive, until no more do. Each has a task of its own, so a slow one
/// doesn't hold up the rest. Ends once all of them are done.
pub async fn handle_all(app: Arc<App>, mut arriving: mpsc::Receiver<Event>) {
    let mut running = JoinSet::new();
    while let Some(event) = arriving.recv().await {
        while running.try_join_next().is_some() {}
        if is_handled(&event.kind) {
            running.spawn(handle(Arc::clone(&app), event));
        }
    }
    while running.join_next().await.is_some() {}
}

fn is_handled(kind: &str) -> bool {
    matches!(
        kind,
        CAUGHT_UP
            | "APPLICATION_COMMAND_PERMISSIONS_UPDATE"
            | "AUTO_MODERATION_ACTION_EXECUTION"
            | "CHANNEL_CREATE"
            | "CHANNEL_DELETE"
            | "CHANNEL_UPDATE"
            | "GUILD_AUDIT_LOG_ENTRY_CREATE"
            | "GUILD_BAN_ADD"
            | "GUILD_BAN_REMOVE"
            | "GUILD_CREATE"
            | "GUILD_MEMBER_ADD"
            | "GUILD_MEMBER_REMOVE"
            | "GUILD_MEMBER_UPDATE"
            | "GUILD_ROLE_CREATE"
            | "GUILD_ROLE_DELETE"
            | "GUILD_ROLE_UPDATE"
            | "INTERACTION_CREATE"
            | "MESSAGE_CREATE"
            | "MESSAGE_DELETE"
            | "MESSAGE_DELETE_BULK"
            | "MESSAGE_REACTION_ADD"
            | "MESSAGE_UPDATE"
            | "PRESENCE_UPDATE"
            | "THREAD_CREATE"
            | "THREAD_DELETE"
            | "THREAD_UPDATE"
            | "WEBHOOKS_UPDATE"
    )
}

async fn handle(app: Arc<App>, event: Event) {
    use {MemberEvent::*, ServerEvent as Server};
    let data = event.data.get();
    let change = &event.change;
    let result = match &*event.kind {
        CAUGHT_UP => {
            // Settings may have changed while Repaint was off.
            app.registration.check_all().await;
            Ok(())
        }
        "APPLICATION_COMMAND_PERMISSIONS_UPDATE" => {
            let changed = app.access.change(data);
            changed.map_err(|error| unreadable(&error))
        }
        "AUTO_MODERATION_ACTION_EXECUTION" => auto_moderation_execution::handle(&app, data).await,
        "CHANNEL_CREATE" => channel::handle(&app, Server::Create, data, change).await,
        "CHANNEL_UPDATE" | "THREAD_UPDATE" => {
            channel::handle(&app, Server::Update, data, change).await
        }
        "CHANNEL_DELETE" | "THREAD_DELETE" => {
            channel::handle(&app, Server::Delete, data, change).await
        }
        "GUILD_AUDIT_LOG_ENTRY_CREATE" => audit_log_entry_create::handle(&app, data).await,
        "GUILD_BAN_ADD" => guild_ban_add::handle(&app, data).await,
        "GUILD_BAN_REMOVE" => guild_ban_add::lifted(&app, data).await,
        "GUILD_CREATE" => guild_create::handle(&app, change).await,
        "GUILD_MEMBER_ADD" => member::handle(&app, Join, data, change).await,
        "GUILD_MEMBER_UPDATE" => member::handle(&app, Update, data, change).await,
        "GUILD_MEMBER_REMOVE" => member::handle(&app, Leave, data, change).await,
        "GUILD_ROLE_CREATE" => role::handle(&app, Server::Create, data, change).await,
        "GUILD_ROLE_UPDATE" => role::handle(&app, Server::Update, data, change).await,
        "GUILD_ROLE_DELETE" => role::handle(&app, Server::Delete, data, change).await,
        "INTERACTION_CREATE" => interaction_create::handle(&app, data).await,
        "MESSAGE_CREATE" => message_create::handle(&app, data).await,
        "MESSAGE_DELETE" | "MESSAGE_DELETE_BULK" => message_delete::handle(&app, data).await,
        "MESSAGE_REACTION_ADD" => message_reaction_add::handle(&app, data).await,
        "MESSAGE_UPDATE" => message_update::handle(&app, data).await,
        "PRESENCE_UPDATE" => presence_update::handle(&app, data),
        "WEBHOOKS_UPDATE" => channel::webhooks_changed(&app, data).await,
        "THREAD_CREATE" => thread_create::handle(&app, data, change).await,
        _ => Ok(()),
    };

    // Those that know their server report failures themselves.
    if let Err(failure) = result {
        let operation = format!("Handle a {} event.", event.kind);
        app.report(&failure, &operation, Place::default());
    }
}

/// The server an event is about.
#[derive(Deserialize)]
struct InServer {
    guild_id: GuildId,
}

/// The server a message is in, or none for a direct message.
#[derive(Deserialize)]
struct MaybeInServer {
    guild_id: Option<GuildId>,
}

fn read<Payload: DeserializeOwned>(data: &str) -> Result<Payload, Failure> {
    serde_json::from_str(data).map_err(|error| unreadable(&error))
}

/// Explains why an event can't be read, without quoting it.
fn unreadable(error: &serde_json::Error) -> Failure {
    Failure::Other(format!("it can't be read (column {})", error.column()))
}
