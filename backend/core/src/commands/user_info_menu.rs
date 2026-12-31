use twilight_model::guild::Permissions;

use super::user_info::show_user_info;
use crate::handling::{Command, Reply};

pub const USER_INFO_MENU: Command = Command {
    name: "User Info",
    description: "Show information about a user.",
    category: "Moderation",
    permissions: Some(Permissions::MODERATE_MEMBERS),
    on_interaction: |app, interaction, settings| {
        Box::pin(async move {
            match interaction.target_id {
                Some(target) => show_user_info(app, settings, target.cast(), None).await,
                None => Ok(Reply::none()),
            }
        })
    },
    ..Command::BASE
};
