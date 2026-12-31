use twilight_model::guild::Permissions;

use crate::{
    ban_requests::refuse_when_off,
    handling::{Command, Reply},
};

pub const REQUEST_BAN: Command = Command {
    name: "Request Ban",
    description: "Request a ban for a user.",
    category: "Moderation",
    permissions: Some(Permissions::MODERATE_MEMBERS),
    answers_itself: true,
    on_interaction: |app, interaction, settings| {
        Box::pin(async move {
            if let Some(refusal) = refuse_when_off(settings, interaction.user())? {
                return Ok(refusal);
            }
            let Some(target) = interaction.target_user() else {
                return Ok(Reply::none());
            };
            app.open_ban_request_form(interaction, settings, target)
                .await
        })
    },
    ..Command::BASE
};
