use std::sync::Arc;

use twilight_model::guild::Permissions;

use crate::{
    handling::{Command, Reply},
    infractions::Filters,
};

pub const VIEW_INFRACTIONS: Command = Command {
    name: "View Infractions",
    description: "View a user's infractions.",
    category: "Moderation",
    permissions: Some(Permissions::MODERATE_MEMBERS),
    on_interaction: |app, interaction, settings| {
        Box::pin(async move {
            let Some(target) = interaction.target_user() else {
                return Ok(Reply::none());
            };
            let (target, viewer) = (Arc::clone(target), &interaction.member);
            app.list_infractions(settings, target, viewer, Filters::default(), 1)
                .await
        })
    },
    ..Command::BASE
};
