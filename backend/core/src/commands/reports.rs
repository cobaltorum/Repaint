use std::sync::Arc;

use serde_json::{Value, json};
use twilight_model::guild::Permissions;

use crate::{
    app::App,
    arguments::Arguments,
    lib::{
        cache::{Member, User},
        handling::{Command, Failure, IncomingMessage, Interaction, Reply},
        reports::{Leaderboard, refuse_when_off},
        settings::GuildSettings,
        variables::member_variables,
    },
};

pub const REPORTS: Command = Command {
    name: "reports",
    description: "Manage the message report system.",
    category: "Moderation",
    examples: &[
        "search",
        "search @member",
        "blacklist @member 7d",
        "leaderboard accuracy",
    ],
    permissions: Some(Permissions::MANAGE_MESSAGES),
    options: Some(options),
    answers_itself: true,
    on_interaction: |app, interaction, settings| {
        Box::pin(on_interaction(app, interaction, settings))
    },
    on_message: Some(|app, message, arguments, settings| {
        Box::pin(on_message(app, message, arguments, settings))
    }),
    ..Command::BASE
};

fn options() -> Value {
    let user = |description: &str, is_required: bool| json!({ "name": "user", "description": description, "type": 6, "required": is_required });
    let duration = json!({
        "name": "duration",
        "description": "How long, between 1 minute and 1 year. Leave empty to block until unblacklisted.",
        "type": 3,
        "required": false,
    });

    let query = json!({
        "name": "query",
        "description": "The leaderboard to display.",
        "type": 3,
        "required": true,
        "choices": Leaderboard::ALL
            .map(|leaderboard| json!({ "name": leaderboard.title(), "value": leaderboard.name() })),
    });

    let subcommand = |name: &str, description: &str, options: Value| json!({ "name": name, "description": description, "type": 1, "options": options });

    json!([
        subcommand(
            "blacklist",
            "Prevent a user from submitting message reports.",
            json!([user("The user to blacklist.", true), duration]),
        ),
        subcommand(
            "unblacklist",
            "Allow a user to submit message reports again.",
            json!([user("The user to unblacklist.", true)]),
        ),
        subcommand(
            "search",
            "Search pending message reports.",
            json!([user("Only show messages authored by this user.", false)]),
        ),
        subcommand(
            "leaderboard",
            "View report-system leaderboards.",
            json!([query]),
        ),
    ])
}

/// What was filled in after a subcommand.
#[derive(Default)]
struct Input {
    user: Option<Arc<User>>,
    duration: Option<String>,
    query: Option<String>,
}

async fn on_interaction(
    app: &App,
    interaction: &Interaction,
    settings: &GuildSettings,
) -> Result<Reply, Failure> {
    app.discord.defer_reply(interaction, true).await?;
    let subcommand = interaction
        .subcommands
        .first()
        .map(String::as_str)
        .unwrap_or_default();
    let input = Input {
        user: interaction.picked_user("user").cloned(),
        duration: interaction.text("duration").map(str::to_owned),
        query: interaction.text("query").map(str::to_owned),
    };

    run(app, settings, &interaction.member, subcommand, input).await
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

    let subcommand = arguments.word().unwrap_or_default().to_lowercase();
    let mut input = Input::default();
    match subcommand.as_str() {
        "blacklist" | "unblacklist" | "search" => {
            // Searching works without a user, but not with one that doesn't exist.
            if !arguments.is_finished() {
                input.user = arguments.user(&app.discord).await?;
                if input.user.is_none() {
                    return refuse(app, settings, member, "target_not_found");
                }
            }

            if subcommand == "blacklist" {
                input.duration = arguments.word();
            }
        }
        "leaderboard" => input.query = arguments.word().map(|query| query.to_lowercase()),
        _ => return Ok(Reply::none()),
    }

    run(app, settings, member, &subcommand, input).await
}

fn refuse(
    app: &App,
    settings: &GuildSettings,
    member: &Member,
    reason: &str,
) -> Result<Reply, Failure> {
    let variables = member_variables("reviewer", &app.cache, settings.id, member);
    settings.reply(&format!("message_report.{reason}"), variables)
}

async fn run(
    app: &App,
    settings: &GuildSettings,
    member: &Member,
    subcommand: &str,
    input: Input,
) -> Result<Reply, Failure> {
    if let Some(refusal) = refuse_when_off(settings, &member.user)? {
        return Ok(refusal);
    }
    if let Some(refusal) = app.refuse_report_manager(settings, member)? {
        return Ok(refusal);
    }

    match (subcommand, input.user) {
        ("blacklist", Some(user)) => {
            let duration = input.duration.as_deref();
            app.block_reporter(settings, member, &user, duration).await
        }
        ("unblacklist", Some(user)) => app.unblock_reporter(settings, member, &user).await,
        ("blacklist" | "unblacklist", None) => refuse(app, settings, member, "target_not_found"),
        ("search", user) => {
            let author_id = user.map(|user| user.id);
            app.search_reports(settings, member, author_id, 1).await
        }
        ("leaderboard", _) => {
            let mut known = Leaderboard::ALL.into_iter();
            let query = input.query.unwrap_or_default();
            match known.find(|leaderboard| leaderboard.name() == query) {
                Some(leaderboard) => {
                    app.show_report_leaderboard(settings, member, leaderboard)
                        .await
                }
                None => refuse(app, settings, member, "invalid_leaderboard"),
            }
        }
        _ => Err(Failure::Other("the options can't be read".to_owned())),
    }
}

pub const REPORT_MESSAGE: Command = Command {
    name: "Report Message",
    description: "Report a message to the server moderators.",
    category: "Moderation",
    answers_itself: true,
    on_interaction: |app, interaction, settings| Box::pin(app.start_report(interaction, settings)),
    ..Command::BASE
};
