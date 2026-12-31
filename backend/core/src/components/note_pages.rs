use crate::{
    app::App,
    handling::{Component, CustomId, Failure, Interaction, Reply, turned_page},
    ids::UserId,
    notes::BUTTONS,
    settings::GuildSettings,
    variables::member_variables,
};

pub const NOTE_PAGES: Component = Component {
    id: CustomId::StartsWith(BUTTONS),
    run: |app, interaction, settings| Box::pin(turn(app, interaction, settings)),
};

async fn turn(
    app: &App,
    interaction: &Interaction,
    settings: &GuildSettings,
) -> Result<Reply, Failure> {
    let read = read(&interaction.custom_id);
    let read = read.ok_or_else(|| Failure::Other("the button can't be read".to_owned()))?;
    let (viewer_id, target_id, page) = read;
    let viewer = &interaction.member;
    if viewer.id() != viewer_id {
        let variables = member_variables("executor", &app.cache, settings.id, viewer);
        return settings.reply("note.pagination_denied", variables);
    }
    let target = app.discord.user(target_id).await?;
    let missing = || Failure::Other(format!("Discord knows no user {target_id}"));
    let target = target.ok_or_else(missing)?;
    app.discord.defer_update(interaction).await?;
    app.list_notes(settings, target, viewer, page).await
}

fn read(custom_id: &str) -> Option<(UserId, UserId, i64)> {
    let parts: Vec<_> = custom_id.split(':').collect();
    let [_, direction, viewer, target, page] = *parts else {
        return None;
    };
    let page = turned_page(direction, page)?;
    Some((viewer.parse().ok()?, target.parse().ok()?, page))
}
