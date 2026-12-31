use std::sync::Arc;

use crate::{
    app::App,
    handling::{Component, CustomId, Failure, Interaction, Reply},
    ids::UserId,
    infractions::{Filters, PAGE_BUTTONS, Source, parse_action},
    settings::GuildSettings,
    variables::member_variables,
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
    let page: i64 = page.parse().ok().filter(|page| *page >= 1)?;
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
        page: match direction {
            "f" => 1,
            "p" => page - 1,
            "n" => page.saturating_add(1),
            // The list stops at its last page.
            "l" => i64::MAX,
            _ => return None,
        },
    })
}
