use std::sync::Arc;

use super::unreadable;
use crate::{
    app::App,
    lib::handling::{Failure, IncomingMessage, Place, run_message},
};

pub async fn handle(app: &Arc<App>, data: &str) -> Result<(), Failure> {
    let message = IncomingMessage::read(data).map_err(|error| unreadable(&error))?;
    let Some(message) = message else {
        return Ok(());
    };

    let message = Arc::new(message);

    // Taken before anything is waited for, since the update that adds an embed can come at once.
    let turn = app.detecting.scans.arrive(message.id);
    let result = async {
        let settings = app.settings.guild(message.guild_id).await?;

        // Nothing waits for these. Bots usually send what alt patterns read.
        let scope = app.scope_of(&message);
        app.check_message_risk(&settings, &message, &scope);
        app.read_alt_patterns(&settings, &message, &scope);
        app.observe_message(&settings, &message, &scope, turn);
        if message.author.bot {
            return Ok(());
        }

        app.count_message(&settings, &message);
        app.tasks.spawn({
            let app = Arc::clone(app);
            let settings = Arc::clone(&settings);
            let message = Arc::clone(&message);
            async move { app.tell_followers(&settings, &message).await }
        });
        if app.check_message(&settings, &message, false).await {
            return Ok(());
        }

        run_message(app, &message, &settings).await
    };

    if let Err(failure) = result.await {
        let place = Place {
            guild_id: Some(message.guild_id),
            channel_id: Some(message.channel_id),
            ..Place::default()
        };
        app.report(&failure, "Process a message command.", place);
    }

    Ok(())
}
