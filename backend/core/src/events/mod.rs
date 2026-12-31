//! What happens when Discord says that something happened, one file for each event.

mod caught_up;
mod command_permissions_update;
mod guild_create;
mod interaction_create;
mod message_create;

use std::sync::Arc;

use tokio::{sync::mpsc, task::JoinSet};

use crate::{
    app::App,
    gateway::{CAUGHT_UP, Event},
    handling::{Failure, Place},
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
            | "GUILD_CREATE"
            | "INTERACTION_CREATE"
            | "MESSAGE_CREATE"
    )
}

async fn handle(app: Arc<App>, event: Event) {
    let data = event.data.get();
    let result = match &*event.kind {
        CAUGHT_UP => {
            caught_up::handle(&app).await;
            Ok(())
        }
        "APPLICATION_COMMAND_PERMISSIONS_UPDATE" => command_permissions_update::handle(&app, data),
        "GUILD_CREATE" => guild_create::handle(&app, &event.change).await,
        "INTERACTION_CREATE" => interaction_create::handle(&app, data).await,
        "MESSAGE_CREATE" => message_create::handle(&app, data).await,
        _ => Ok(()),
    };
    // Those that know their server report failures themselves.
    if let Err(failure) = result {
        let operation = format!("Handle a {} event.", event.kind);
        app.report(&failure, &operation, Place::default());
    }
}

/// Explains why an event can't be read, without quoting it.
fn unreadable(error: &serde_json::Error) -> Failure {
    Failure::Other(format!("it can't be read (column {})", error.column()))
}
