use twilight_model::guild::Permissions;

use crate::{
    handling::{Command, Reply},
    purge::PurgeOrder,
};

pub const PURGE_USER_FROM_HERE: Command = Command {
    name: "Purge User From Here",
    description: "Delete a message and everything its author sent after it, up to 100 messages.",
    category: "Moderation",
    permissions: Some(Permissions::MANAGE_MESSAGES),
    on_interaction: |app, interaction, settings| {
        Box::pin(async move {
            let (Some(message), Some(channel_id)) =
                (interaction.target_message(), interaction.channel_id)
            else {
                return Ok(Reply::none());
            };
            let order = PurgeOrder::from_message(
                settings,
                &interaction.member,
                channel_id,
                message.id,
                interaction.id.cast(),
                Some(message.author.id),
            );
            app.ask_to_purge_from(&order).await
        })
    },
    ..Command::BASE
};
