use std::sync::Arc;

use repaint_text::parse_number;
use serde_json::{Value, json};
use twilight_model::guild::Permissions;

use crate::{
    app::App,
    arguments::Arguments,
    lib::{
        handling::{Asker, Command, Failure, Flag, IncomingMessage, Interaction, Reply},
        infractions::{ClearRequest, MAX_AUDIT_REASON_LENGTH, MAX_CLEAR_COUNT, Order, Person},
        settings::GuildSettings,
        variables::member_variables,
    },
};

const COUNT: Flag = Flag::value(&["count", "c"]);
const LATEST: Flag = Flag::switch(&["latest", "l"]);
const OLDEST: Flag = Flag::switch(&["oldest", "o"]);
const UNDO: Flag = Flag::switch(&["undo-punishment", "undo"]);

pub const CLEAR_INFRACTIONS: Command = Command {
    name: "clear-infractions",
    description: "Clear a user's infractions, or only their latest or oldest few.",
    category: "Moderation",
    examples: &[
        "123456789012345678 Fresh start after an appeal",
        "123456789012345678 --count 5",
        "123456789012345678 --count 3 --oldest --undo",
    ],
    permissions: Some(Permissions::MANAGE_GUILD),
    options: Some(options),
    flags: &[COUNT, LATEST, OLDEST, UNDO],
    on_interaction: |app, interaction, settings| {
        Box::pin(on_interaction(app, interaction, settings))
    },
    on_message: Some(|app, message, arguments, settings| {
        Box::pin(on_message(app, message, arguments, settings))
    }),
    ..Command::BASE
};

fn options() -> Value {
    json!([
        {
            "name": "target",
            "type": 6,
            "description": "The user whose infractions to clear.",
            "required": true,
        },
        {
            "name": "count",
            "type": 4,
            "description": "Only clear this many. Leave empty to clear all of them.",
            "required": false,
            "min_value": 1,
            "max_value": MAX_CLEAR_COUNT,
        },
        {
            "name": "order",
            "type": 3,
            "description": "Which infractions a count clears. Defaults to the latest.",
            "required": false,
            "choices": [
                { "name": "Latest", "value": "latest" },
                { "name": "Oldest", "value": "oldest" },
            ],
        },
        {
            "name": "reason",
            "type": 3,
            "description": "The reason for clearing the infractions.",
            "required": false,
            "min_length": 1,
            "max_length": MAX_AUDIT_REASON_LENGTH,
        },
        {
            "name": "undo-punishment",
            "type": 5,
            "description": "Undo the latest active mute or ban among the cleared infractions.",
            "required": false,
        },
    ])
}

async fn on_interaction(
    app: &Arc<App>,
    interaction: &Arc<Interaction>,
    settings: &Arc<GuildSettings>,
) -> Result<Reply, Failure> {
    let Some(target) = interaction.picked_person("target") else {
        return Ok(Reply::none());
    };

    let request = ClearRequest {
        target,
        count: interaction.integer("count"),
        order: match interaction.text("order") {
            Some("oldest") => Order::Oldest,
            _ => Order::Latest,
        },
        undoes: interaction.is_on("undo-punishment").unwrap_or_default(),
        reason: interaction.text("reason").map(str::to_owned),
        executor: Arc::clone(&interaction.member),
    };

    let asker = Asker::Interaction(interaction);

    app.ask_to_clear(asker, settings, request).await
}

async fn on_message(
    app: &Arc<App>,
    message: &IncomingMessage,
    mut arguments: Arguments,
    settings: &Arc<GuildSettings>,
) -> Result<Reply, Failure> {
    let Some(executor) = &message.member else {
        return Ok(Reply::none());
    };

    let refuse = |key: &str| {
        let variables = member_variables("executor", &app.cache, settings.id, executor);
        settings.reply(key, variables)
    };
    if arguments.is_finished() {
        return refuse("clear_infractions.target_required");
    }

    let target: Option<Person> = arguments.person(&app.discord, None).await?;
    let Some(target) = target else {
        return refuse("clear_infractions.target_not_found");
    };

    let count = arguments.value(COUNT.keys);
    let count = count.map(|count| parse_number(count).unwrap_or_default());
    let is_allowed =
        |count: f64| count.fract() == 0.0 && (1.0..=MAX_CLEAR_COUNT as f64).contains(&count);
    if count.is_some_and(|count| !is_allowed(count)) {
        return refuse("clear_infractions.count_invalid");
    }

    let is_oldest = arguments.has(OLDEST.keys);
    if is_oldest && arguments.has(LATEST.keys) {
        return refuse("clear_infractions.order_conflict");
    }

    let request = ClearRequest {
        target,
        count: count.map(|count| count as i64),
        order: if is_oldest {
            Order::Oldest
        } else {
            Order::Latest
        },
        undoes: arguments.has(UNDO.keys),
        reason: arguments.rest(),
        executor: Arc::clone(executor),
    };

    app.ask_to_clear(Asker::Message(message), settings, request)
        .await
}
