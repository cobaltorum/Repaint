use std::sync::Arc;

use super::unreadable;
use crate::{
    app::App,
    handling::{Failure, IncomingMessage, Place, run_message},
};

pub async fn handle(app: &Arc<App>, data: &str) -> Result<(), Failure> {
    let message = IncomingMessage::read(data).map_err(|error| unreadable(&error))?;
    let Some(message) = message.filter(|message| !message.author.bot) else {
        return Ok(());
    };

    let result = async {
        let settings = app.settings.guild(message.guild_id).await?;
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
