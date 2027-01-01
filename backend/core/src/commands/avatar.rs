use std::sync::Arc;

use serde_json::json;

use crate::{
    app::App,
    arguments::Arguments,
    lib::{
        cache::{Member, User},
        handling::{Command, Failure, IncomingMessage, Interaction, Reply},
        media,
        settings::GuildSettings,
        variables::{object, user_variables},
    },
};

pub const AVATAR: Command = Command {
    name: "avatar",
    description: "Show a user's global and server avatars.",
    examples: &["", "@member"],
    options: Some(|| {
        json!([{
            "name": "target",
            "description": "The user to display. Defaults to you.",
            "type": 6,
        }])
    }),
    on_interaction: |app, interaction, settings| {
        Box::pin(on_interaction(app, interaction, settings))
    },
    on_message: Some(|app, message, arguments, settings| {
        Box::pin(on_message(app, message, arguments, settings))
    }),
    ..Command::BASE
};

async fn on_interaction(
    app: &App,
    interaction: &Interaction,
    settings: &GuildSettings,
) -> Result<Reply, Failure> {
    let target = interaction
        .picked_user("target")
        .unwrap_or(interaction.user());
    let member = if target.id == interaction.user().id {
        Some(&interaction.member)
    } else {
        interaction.picked_member("target")
    };
    show(app, settings, target, member.cloned()).await
}

async fn on_message(
    app: &App,
    message: &IncomingMessage,
    mut arguments: Arguments,
    settings: &GuildSettings,
) -> Result<Reply, Failure> {
    let target = if arguments.is_finished() {
        Some(Arc::clone(&message.author))
    } else {
        arguments.user(&app.discord).await?
    };
    let Some(target) = target else {
        return settings.reply("avatar.target_not_found", object!({}));
    };

    let member = message
        .member
        .clone()
        .filter(|member| member.id() == target.id);

    show(app, settings, &target, member).await
}

async fn show(
    app: &App,
    settings: &GuildSettings,
    target: &User,
    member: Option<Arc<Member>>,
) -> Result<Reply, Failure> {
    let member = match member {
        Some(member) => Some(member),
        None => app
            .discord
            .member(settings.id, target.id)
            .await
            .unwrap_or_default(),
    };

    let large = |address: String| format!("{address}?size=4096");

    let mut variables = user_variables("target", target);
    variables.extend(object!({
        "target_global_avatar_url": large(media::avatar(target)),
        "target_member_avatar_url": member
            .map(|member| large(media::member_avatar(settings.id, &member))),
    }));

    settings.reply("avatar.done", variables)
}
