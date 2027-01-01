use std::sync::Arc;

use repaint_database::tables::InfractionAction;
use serde_json::{Value, json};
use twilight_model::guild::Permissions;

use crate::{
    app::App,
    arguments::{Arguments, parse_user_id},
    lib::{
        handling::{Command, Failure, Flag, IncomingMessage, Reply},
        infractions::{Filters, Source, parse_action},
        settings::GuildSettings,
        variables::member_variables,
    },
};

const ACTION: Flag = Flag::value(&["action", "a"]);
const SOURCE: Flag = Flag::value(&["source", "s"]);
const MODERATOR: Flag = Flag::value(&["moderator", "mod", "m"]);

pub const LIST_INFRACTIONS: Command = Command {
    name: "list-infractions",
    description: "View your infractions or search another user's history.",
    category: "Moderation",
    examples: &["", "@member --action Warn --source Manual"],
    options: Some(options),
    flags: &[ACTION, SOURCE, MODERATOR],
    on_interaction: |app, interaction, settings| {
        Box::pin(async move {
            let target = interaction.picked_user("user");
            let target = Arc::clone(target.unwrap_or(interaction.user()));
            let filters = Filters {
                action: interaction.text("action").and_then(parse_action),
                source: interaction.text("source").and_then(Source::parse),
                moderator_id: interaction.picked("moderator"),
            };

            app.list_infractions(settings, target, &interaction.member, filters, 1)
                .await
        })
    },
    on_message: Some(|app, message, arguments, settings| {
        Box::pin(on_message(app, message, arguments, settings))
    }),
    ..Command::BASE
};

fn options() -> Value {
    let choices = |names: Vec<&str>| -> Value {
        let choices = names.into_iter();
        choices
            .map(|name| json!({ "name": name, "value": name }))
            .collect()
    };

    let actions = InfractionAction::ALL.iter().map(|action| action.name());
    json!([
        {
            "name": "user",
            "type": 6,
            "description": "The user whose infractions should be listed.",
            "required": false,
        },
        {
            "name": "action",
            "type": 3,
            "description": "Only include one infraction action.",
            "required": false,
            "choices": choices(actions.collect()),
        },
        {
            "name": "source",
            "type": 3,
            "description": "Only include infractions from one source.",
            "required": false,
            "choices": choices(Source::ALL.map(Source::name).into()),
        },
        {
            "name": "moderator",
            "type": 6,
            "description": "Only include infractions issued by one moderator.",
            "required": false,
        },
    ])
}

async fn on_message(
    app: &App,
    message: &IncomingMessage,
    mut arguments: Arguments,
    settings: &GuildSettings,
) -> Result<Reply, Failure> {
    let Some(viewer) = &message.member else {
        return Ok(Reply::none());
    };

    let refuse = |key: &str, filter: Option<&str>| {
        let mut variables = member_variables("executor", &app.cache, settings.id, viewer);
        if let Some(filter) = filter {
            let name = "infraction_list_invalid_filter".to_owned();
            variables.insert(name, filter.into());
        }
        settings.reply(key, variables)
    };

    let target = if arguments.is_finished() {
        Some(Arc::clone(&message.author))
    } else {
        arguments.user(&app.discord).await?
    };
    let Some(target) = target else {
        return refuse("list_infractions.target_not_found", None);
    };

    let given = |flag: Flag| arguments.value(flag.keys).filter(|text| !text.is_empty());
    let action = given(ACTION);
    let source = given(SOURCE);

    let moderator = given(MODERATOR);
    let filters = Filters {
        action: action.and_then(parse_action),
        source: source.and_then(Source::parse),
        moderator_id: moderator.and_then(parse_user_id),
    };
    if action.is_some() && filters.action.is_none() {
        return refuse("list_infractions.invalid_action", action);
    }
    if source.is_some() && filters.source.is_none() {
        return refuse("list_infractions.invalid_source", source);
    }
    if moderator.is_some() && filters.moderator_id.is_none() {
        return refuse("list_infractions.moderator_not_found", None);
    }

    app.list_infractions(settings, target, viewer, filters, 1)
        .await
}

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
            let target = Arc::clone(target);
            let viewer = &interaction.member;
            app.list_infractions(settings, target, viewer, Filters::default(), 1)
                .await
        })
    },
    ..Command::BASE
};
