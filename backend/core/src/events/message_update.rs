use super::{MaybeInServer, read};
use crate::{
    app::App,
    discord::ReceivedMessage,
    handling::{Failure, Place},
};

pub async fn handle(app: &App, data: &str) -> Result<(), Failure> {
    let MaybeInServer { guild_id } = read(data)?;
    let Some(guild_id) = guild_id else {
        return Ok(());
    };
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
