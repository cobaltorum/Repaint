use std::sync::Arc;

use crate::{
    app::App,
    commands::LIST_INFRACTIONS,
    lib::{
        handling::{Component, CustomId, Failure, Interaction, Reply, turned_page},
        infractions::{Filters, PAGE_BUTTONS, Source, parse_action},
        settings::GuildSettings,
        utils::UserId,
        variables::member_variables,
    },
};

pub const INFRACTION_PAGES: Component = Component {
    id: CustomId::StartsWith(PAGE_BUTTONS),
    run: |app, interaction, settings| Box::pin(turn(app, interaction, settings)),
};

/// What a button's ID says.
struct Turn {
    viewer_id: UserId,
    target_id: UserId,
    filters: Filters,
    page: i64,
}

async fn turn(
    app: &App,
    interaction: &Interaction,
    settings: &GuildSettings,
) -> Result<Reply, Failure> {
    let read = read(&interaction.custom_id);
    let turn = read.ok_or_else(|| Failure::Other("the button can't be read".to_owned()))?;
    let viewer: &Arc<_> = &interaction.member;
    if viewer.id() != turn.viewer_id {
        let variables = member_variables("executor", &app.cache, settings.id, viewer);
        return settings.reply("list_infractions.pagination_denied", variables);
    }
    let target = app.discord.user(turn.target_id).await?;
    let missing = || Failure::Other(format!("Discord knows no user {}", turn.target_id));
    let target = target.ok_or_else(missing)?;
    app.discord.defer_update(interaction).await?;
    app.list_infractions(settings, target, viewer, turn.filters, turn.page)
        .await
}

fn read(custom_id: &str) -> Option<Turn> {
    let parts: Vec<_> = custom_id.split(':').collect();
    let [
        _,
        direction,
        viewer,
        target,
        moderator,
        action,
        source,
        page,
    ] = *parts
    else {
        return None;
    };
    let page = turned_page(direction, page)?;
    let mut filters = Filters::default();
    if moderator != "*" {
        filters.moderator_id = Some(moderator.parse().ok()?);
    }
    if action != "*" {
        filters.action = Some(parse_action(action)?);
    }
    if source != "*" {
        filters.source = Some(Source::parse(source)?);
    }
    Some(Turn {
        viewer_id: viewer.parse().ok()?,
        target_id: target.parse().ok()?,
        filters,
        page,
    })
}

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
