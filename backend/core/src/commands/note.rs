use std::sync::Arc;

use serde_json::{Value, json};
use twilight_model::guild::Permissions;

use crate::{
    app::App,
    arguments::Arguments,
    components::NOTE_FORM_ID,
    lib::{
        handling::{Command, Failure, IncomingMessage, Interaction, Reply},
        infractions::record_id_option,
        notes::MAX_NOTE_LENGTH,
        settings::GuildSettings,
        utils::form_title,
        variables::member_variables,
    },
};

pub const NOTE: Command = Command {
    name: "note",
    description: "Add, view, edit, or remove private moderator notes on a user.",
    category: "Moderation",
    examples: &[
        "add @member Warned verbally in voice chat.",
        "list @member",
        "edit 123456789012345678 Warned twice in voice chat.",
        "remove 123456789012345678",
    ],
    permissions: Some(Permissions::MANAGE_MESSAGES),
    options: Some(options),
    on_interaction: |app, interaction, settings| {
        Box::pin(on_interaction(app, interaction, settings))
    },
    on_message: Some(|app, message, arguments, settings| {
        Box::pin(on_message(app, message, arguments, settings))
    }),
    ..Command::BASE
};

fn options() -> Value {
    let user = |description: &str| json!({ "name": "user", "description": description, "type": 6, "required": true });
    let content = json!({
        "name": "content",
        "description": "The note's text.",
        "type": 3,
        "required": true,
        "max_length": MAX_NOTE_LENGTH,
    });

    let id = record_id_option("id", "The ID of the note.", true);
    let subcommand = |name: &str, description: &str, options: Value| json!({ "name": name, "description": description, "type": 1, "options": options });

    json!([
        subcommand(
            "add",
            "Add a note to a user.",
            json!([user("The user the note is about."), content]),
        ),
        subcommand(
            "list",
            "View the notes on a user.",
            json!([user("The user whose notes are shown.")]),
        ),
        subcommand("edit", "Replace a note's text.", json!([id, content])),
        subcommand("remove", "Remove a note.", json!([id])),
    ])
}

async fn on_interaction(
    app: &App,
    interaction: &Interaction,
    settings: &GuildSettings,
) -> Result<Reply, Failure> {
    let executor = &interaction.member;
    let user = interaction.picked_user("user").cloned();
    let id = interaction.record_id("id");
    let content = interaction.text("content");
    let subcommand = interaction.subcommands.first().map(String::as_str);

    match (subcommand, user, id) {
        (Some("add"), Some(user), _) => app.add_note(settings, user, content, executor).await,
        (Some("list"), Some(user), _) => app.list_notes(settings, user, executor, 1).await,
        (Some("edit"), _, Some(id)) => app.edit_note(settings, id, content, executor).await,
        (Some("remove"), _, Some(id)) => app.remove_note(settings, id, executor).await,
        _ => Err(Failure::Other("the options can't be read".to_owned())),
    }
}

async fn on_message(
    app: &App,
    message: &IncomingMessage,
    mut arguments: Arguments,
    settings: &GuildSettings,
) -> Result<Reply, Failure> {
    let Some(executor) = &message.member else {
        return Ok(Reply::none());
    };

    let refuse = |key: &str| {
        let variables = member_variables("executor", &app.cache, settings.id, executor);
        settings.reply(key, variables)
    };
    let action = arguments.word().unwrap_or_default().to_lowercase();

    match action.as_str() {
        "add" | "list" => {
            let target: Option<Arc<_>> = arguments.user(&app.discord).await?;
            let Some(target) = target else {
                return refuse("note.target_not_found");
            };
            if action == "list" {
                return app.list_notes(settings, target, executor, 1).await;
            }

            let content = arguments.rest();

            app.add_note(settings, target, content.as_deref(), executor)
                .await
        }
        "edit" | "remove" => {
            let Some(id) = arguments.record_id() else {
                return refuse("note.id_required");
            };
            if action == "remove" {
                return app.remove_note(settings, id, executor).await;
            }

            let content = arguments.rest();

            app.edit_note(settings, id, content.as_deref(), executor)
                .await
        }
        // The message may be for another bot with the same prefix.
        _ => Ok(Reply::none()),
    }
}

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
