use std::sync::Arc;

use super::{MaybeInServer, read, unreadable};
use crate::{
    app::App,
    lib::{
        discord::ReceivedMessage,
        handling::{Failure, IncomingMessage, Place},
    },
};

pub async fn handle(app: &Arc<App>, data: &str) -> Result<(), Failure> {
    let MaybeInServer { guild_id } = read(data)?;
    let Some(guild_id) = guild_id else {
        return Ok(());
    };

    let incoming = IncomingMessage::read(data).map_err(|error| unreadable(&error))?;
    let incoming = incoming.map(Arc::new);
    if let Some(message) = &incoming {
        let turn = app.detecting.scans.arrive(message.id);
        let own = Arc::clone(app);
        let message = Arc::clone(message);
        let operation = "Could not scan a changed message.";
        app.in_background(guild_id, operation, async move {
            let settings = own.settings.guild(guild_id).await?;
            if message.edited_at.is_some() {
                return own.observe_edit(&settings, &message).await;
            }
            own.observe_embeds(&settings, &message, turn).await
        });
    }

    if let Some(incoming) =
        incoming.filter(|message| message.edited_at.is_some() && !message.author.bot)
    {
        match app.settings.guild(guild_id).await {
            Ok(settings) => {
                app.check_message(&settings, &incoming, true).await;
            }
            Err(error) => {
                let place = Place {
                    channel_id: Some(incoming.channel_id),
                    ..Place::server(guild_id)
                };
                let operation = "Inspect an edited message against automod.";
                app.report(&error.into(), operation, place);
            }
        }
    }

    let message: ReceivedMessage = read(data)?;
    if let Err(failure) = app.reported_message_edited(guild_id, &message).await {
        let place = Place::server(guild_id);
        app.report(&failure, "Record a reported message's edit.", place);
    }

    if let Err(failure) = app.log_edited_message(guild_id, &message).await {
        let place = Place {
            channel_id: Some(message.channel_id),
            ..Place::server(guild_id)
        };
        app.report(&failure, "Log an edited message.", place);
    }

    Ok(())
}
