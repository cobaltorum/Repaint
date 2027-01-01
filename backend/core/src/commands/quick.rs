use repaint_text::parse_number;
use serde_json::{Value, json};
use twilight_model::guild::Permissions;

use crate::{
    app::App,
    arguments::Arguments,
    lib::{
        handling::{Command, Failure, Flag, IncomingMessage, Interaction, Reply},
        infractions::MAX_REASON_LENGTH,
        quick_actions::{Input, MAX_PURGE, QuickAction, Subcommand},
        settings::GuildSettings,
    },
};

const PURGE_AMOUNT: Flag = Flag::value(&["purge_amount", "purge", "p"]);

pub const QUICK: Command = Command {
    name: "quick",
    description: "Manage your reaction-triggered moderation actions.",
    category: "Moderation",
    examples: &[
        "mutes add 🔇 1h Spamming --purge_amount 10",
        "purges add 🧹 50",
        "mutes list",
        "purges remove 🧹",
    ],
    permissions: Some(Permissions::MODERATE_MEMBERS),
    options: Some(options),
    flags: &[PURGE_AMOUNT],
    on_interaction: |app, interaction, settings| {
        Box::pin(on_interaction(app, interaction, settings))
    },
    on_message: Some(|app, message, arguments, settings| {
        Box::pin(on_message(app, message, arguments, settings))
    }),
    ..Command::BASE
};

fn options() -> Value {
    let reaction = |description: &str| json!({ "name": "reaction", "description": description, "type": 3, "required": true });
    let group = |name: &str, what: &str, add: Value| {
        let plain = |name: &str, description: String| json!({ "name": name, "description": description, "type": 1 });
        let subcommand = |name: &str, description: String, options: Value| {
            let mut subcommand = plain(name, description);
            subcommand["options"] = options;
            subcommand
        };
        json!({
            "name": name,
            "description": format!("Manage your {what} reactions."),
            "type": 2,
            "options": [
                subcommand("add", format!("Add a {what} reaction."), add),
                subcommand(
                    "remove",
                    format!("Remove a {what} reaction."),
                    json!([reaction(&format!("The {what} reaction to remove."))]),
                ),
                plain("list", format!("List your {what} reactions.")),
                plain("clear", format!("Clear all of your {what} reactions.")),
            ],
        })
    };

    let mute = json!([
        reaction("The Unicode or server emoji that triggers the mute."),
        {
            "name": "duration",
            "description": "The mute duration, between 1 minute and 28 days.",
            "type": 3,
            "required": true,
        },
        {
            "name": "reason",
            "description": "The reason recorded when the mute executes.",
            "type": 3,
            "required": true,
            "min_length": 1,
            "max_length": MAX_REASON_LENGTH,
        },
        {
            "name": "purge_amount",
            "description": "Recent target messages to delete when the mute executes.",
            "type": 4,
            "min_value": 0,
            "max_value": MAX_PURGE,
        },
    ]);

    let purge = json!([
        reaction("The Unicode or server emoji that triggers the purge."),
        {
            "name": "amount",
            "description": "The number of recent target messages to delete.",
            "type": 4,
            "required": true,
            "min_value": 1,
            "max_value": MAX_PURGE,
        },
    ]);

    json!([
        group("mutes", "quick mute", mute),
        group("purges", "quick purge", purge),
    ])
}

fn read(group: &str, subcommand: &str) -> Option<(QuickAction, Subcommand)> {
    let action = match group {
        "mutes" => QuickAction::Mute,
        "purges" => QuickAction::Purge,
        _ => return None,
    };
    Some((action, Subcommand::read(subcommand)?))
}

async fn on_interaction(
    app: &App,
    interaction: &Interaction,
    settings: &GuildSettings,
) -> Result<Reply, Failure> {
    let unreadable = || Failure::Other("the options can't be read".to_owned());
    let [group, subcommand] = interaction.subcommands.as_slice() else {
        return Err(unreadable());
    };

    let (action, subcommand) = read(group, subcommand).ok_or_else(unreadable)?;
    let text = |name| interaction.text(name).map(str::to_owned);
    let amount = match action {
        QuickAction::Mute => "purge_amount",
        QuickAction::Purge => "amount",
    };
    let input = Input {
        reaction: text("reaction"),
        duration: text("duration"),
        reason: text("reason"),
        purge_amount: interaction.integer(amount).map(|amount| amount as f64),
    };

    app.manage_quick_actions(settings, &interaction.member, action, subcommand, input)
        .await
}

async fn on_message(
    app: &App,
    message: &IncomingMessage,
    mut arguments: Arguments,
    settings: &GuildSettings,
) -> Result<Reply, Failure> {
    let Some(member) = &message.member else {
        return Ok(Reply::none());
    };

    let mut word = || arguments.word().unwrap_or_default().to_lowercase();
    let group = word();
    let subcommand = word();
    let Some((action, subcommand)) = read(&group, &subcommand) else {
        return Ok(Reply::none());
    };

    let mut input = Input::default();
    if matches!(subcommand, Subcommand::Add | Subcommand::Remove) {
        input.reaction = arguments.word();
    }

    if subcommand == Subcommand::Add {
        let amount = match action {
            QuickAction::Mute => {
                input.duration = arguments.duration(false);
                input.reason = arguments.rest();
                arguments.value(PURGE_AMOUNT.keys).map(str::to_owned)
            }
            QuickAction::Purge => arguments.word(),
        };

        // What isn't a number is refused later, like a number that's too high.
        input.purge_amount = amount.map(|amount| parse_number(&amount).unwrap_or(f64::NAN));
    }

    app.manage_quick_actions(settings, member, action, subcommand, input)
        .await
}
