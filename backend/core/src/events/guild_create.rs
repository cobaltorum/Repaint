use crate::{
    app::App,
    lib::{cache::Change, handling::Failure},
};

/// Registers a server's commands when Repaint joins it, or came back after an outage.
pub async fn handle(app: &App, change: &Change) -> Result<(), Failure> {
    let Change::Guild(changed) = change else {
        return Ok(());
    };

    match &changed.after {
        Some(guild) if !guild.unavailable => {
            app.access.forget(guild.id);
            app.registration.check(guild.id, false).await
        }
        _ => Ok(()),
    }
}
