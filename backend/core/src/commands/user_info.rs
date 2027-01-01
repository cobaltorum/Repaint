use serde_json::json;
use twilight_model::guild::Permissions;

use crate::{
    app::App,
    lib::{
        cache::Member,
        handling::{Command, Failure, Reply},
        settings::GuildSettings,
        utils::UserId,
        variables::{member_variables, object, user_info_variables, user_variables},
    },
};

pub const USER_INFO: Command = Command {
    name: "userinfo",
    description: "Show information about a user.",
    examples: &["", "@member"],
    permissions: Some(Permissions::MODERATE_MEMBERS),
    options: Some(|| {
        json!([{
            "name": "target",
            "description": "The user to display. Defaults to you.",
            "type": 6,
        }])
    }),
    on_interaction: |app, interaction, settings| {
        Box::pin(async move {
            let target = interaction
                .picked("target")
                .unwrap_or(interaction.user().id);
            show_user_info(app, settings, target, None).await
        })
    },
    on_message: Some(|app, message, mut arguments, settings| {
        Box::pin(async move {
            let target = if arguments.is_finished() {
                Some(message.author.id)
            } else {
                arguments.user(&app.discord).await?.map(|user| user.id)
            };
            match target {
                Some(target) => show_user_info(app, settings, target, None).await,
                None => settings.reply("user_info.target_not_found", object!({})),
            }
        })
    }),
    ..Command::BASE
};

/// Describes a user, who doesn't have to be in the server.
///
/// # Arguments
///
/// * `viewer` - Who asks, when that wasn't through the command. They need to be allowed to use it
///   for anyone but themselves.
pub async fn show_user_info(
    app: &App,
    settings: &GuildSettings,
    target: UserId,
    viewer: Option<&Member>,
) -> Result<Reply, Failure> {
    if let Some(viewer) = viewer.filter(|viewer| viewer.id() != target)
        && !app.may_use(settings, viewer, &USER_INFO).await?
    {
        let mut variables = member_variables("executor", &app.cache, settings.id, viewer);
        variables.insert("command_name".to_owned(), "userinfo".into());
        return settings.reply("command.permission_denied", variables);
    }

    // What can't be found out is left out.
    let (member, ban) = tokio::join!(
        app.discord.member(settings.id, target),
        app.discord.ban(settings.id, target)
    );
    let member = member.unwrap_or_default();
    let ban = ban.unwrap_or_default();
    let user = match &member {
        Some(member) => Some(member.user.clone()),
        None => app.discord.user(target).await.unwrap_or_default(),
    };
    let Some(user) = user else {
        let variables = object!({ "target_id": target });
        return settings.reply("user_info.fetch_failed", variables);
    };

    let mut variables = user_variables("target", &user);
    let member = member.as_deref();
    let ban = ban.as_ref();
    variables.extend(user_info_variables(&app.cache, settings.id, member, ban));

    settings.reply("user_info.details", variables)
}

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
