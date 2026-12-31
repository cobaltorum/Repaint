use serde_json::json;
use twilight_model::guild::Permissions;

use crate::{
    components::NOTE_FORM_ID,
    handling::{Command, Reply},
    notes::MAX_NOTE_LENGTH,
    text::form_title,
};

pub const ADD_NOTE: Command = Command {
    name: "Add Note",
    description: "Write a private moderator note on a user.",
    category: "Moderation",
    permissions: Some(Permissions::MANAGE_MESSAGES),
    answers_itself: true,
    on_interaction: |app, interaction, _| {
        Box::pin(async move {
            let Some(target) = interaction.target_user() else {
                return Ok(Reply::none());
            };
            let form = json!({
                "custom_id": format!("{NOTE_FORM_ID}{}", target.id),
                "title": form_title(&format!("Note on {}", target.username)),
                "components": [{
                    "type": 18,
                    "label": "Note",
                    "description": "Only moderators can see it.",
                    "component": {
                        "type": 4,
                        "custom_id": "content",
                        "style": 2,
                        "required": true,
                        "max_length": MAX_NOTE_LENGTH,
                    },
                }],
            });
            app.discord.show_modal(interaction, &form).await?;
            Ok(Reply::none())
        })
    },
    ..Command::BASE
};
