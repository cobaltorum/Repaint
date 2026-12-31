use crate::{
    app::App,
    commands::LIST_INFRACTIONS,
    handling::{Component, CustomId, Failure, Interaction, Reply},
    infractions::Filters,
    settings::GuildSettings,
    variables::member_variables,
};

const BUTTON: &str = "infraction-search:";

/// The button on logs that lists a member's infractions.
pub const INFRACTION_SEARCH: Component = Component {
    id: CustomId::StartsWith(BUTTON),
    run: |app, interaction, settings| Box::pin(search(app, interaction, settings)),
};

async fn search(
    app: &App,
    interaction: &Interaction,
    settings: &GuildSettings,
) -> Result<Reply, Failure> {
    app.discord.defer_reply(interaction, true).await?;
    let viewer = &interaction.member;
    let mut variables = member_variables("executor", &app.cache, settings.id, viewer);
    // This also works in servers that turned the command itself off.
    let channel = match interaction.channel_id {
        Some(id) => app.discord.channel(settings.id, id).await?,
        None => None,
    };
    let is_allowed = match channel {
        Some(channel) => {
            app.may_use(settings, viewer, &LIST_INFRACTIONS).await?
                && app
                    .refusal_in(settings, viewer, &channel, &LIST_INFRACTIONS)
                    .await?
                    .is_none()
        }
        None => false,
    };
    if !is_allowed {
        variables.insert("command_name".to_owned(), LIST_INFRACTIONS.name.into());
        return settings.reply("command.permission_denied", variables);
    }

    let id = interaction.custom_id.trim_start_matches(BUTTON).parse();
    let target = match id {
        Ok(id) => app.discord.user(id).await.ok().flatten(),
        Err(_) => None,
    };
    let Some(target) = target else {
        return settings.reply("list_infractions.target_not_found", variables);
    };
    app.list_infractions(settings, target, viewer, Filters::default(), 1)
        .await
}
