use twilight_model::guild::Permissions;

use crate::lib::{
    handling::{Asker, Command, Reply},
    reviews::Reviewed,
};

pub const CLEAR_REPORTS: Command = Command {
    name: "clear-reports",
    description: "Clear every open message report at once.",
    category: "Moderation",
    permissions: Some(Permissions::MANAGE_GUILD),
    on_interaction: |app, interaction, settings| {
        Box::pin(async move {
            let asker = Asker::Interaction(interaction);
            let member = &interaction.member;
            app.ask_to_clear_open(asker, settings, member, Reviewed::Reports)
                .await
        })
    },
    on_message: Some(|app, message, _, settings| {
        Box::pin(async move {
            let Some(member) = &message.member else {
                return Ok(Reply::none());
            };
            app.ask_to_clear_open(Asker::Message(message), settings, member, Reviewed::Reports)
                .await
        })
    }),
    ..Command::BASE
};

pub const CLEAR_BAN_REQUESTS: Command = Command {
    name: "clear-ban-requests",
    description: "Clear every open ban request at once.",
    category: "Moderation",
    permissions: Some(Permissions::MANAGE_GUILD),
    on_interaction: |app, interaction, settings| {
        Box::pin(async move {
            let asker = Asker::Interaction(interaction);
            let member = &interaction.member;
            app.ask_to_clear_open(asker, settings, member, Reviewed::BanRequests)
                .await
        })
    },
    on_message: Some(|app, message, _, settings| {
        Box::pin(async move {
            let Some(member) = &message.member else {
                return Ok(Reply::none());
            };

            app.ask_to_clear_open(
                Asker::Message(message),
                settings,
                member,
                Reviewed::BanRequests,
            )
            .await
        })
    }),
    ..Command::BASE
};
