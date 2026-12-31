use twilight_model::guild::Permissions;

use super::evidence::{self, NewEvidence};
use crate::{
    handling::{Command, Reply},
    infractions::{EvidenceFiles, MessageEvidence},
};

pub const ADD_EVIDENCE: Command = Command {
    name: "Add as Evidence",
    description: "Add a transcript of a message to your latest infraction as evidence.",
    category: "Moderation",
    permissions: Some(Permissions::MODERATE_MEMBERS),
    on_interaction: |app, interaction, settings| {
        Box::pin(async move {
            let Some(message) = interaction.target_message() else {
                return Ok(Reply::none());
            };
            let new = NewEvidence {
                files: EvidenceFiles::of_message(Some(message)),
                message: Some(MessageEvidence {
                    message: Some(message.clone()),
                    id: message.id,
                    author_id: message.author.id,
                    channel_id: message.channel_id,
                }),
                ..NewEvidence::default()
            };
            evidence::add(app, settings, new, &interaction.member).await
        })
    },
    ..Command::BASE
};
