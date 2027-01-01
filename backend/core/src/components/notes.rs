use crate::{
    app::App,
    commands::ADD_NOTE,
    lib::{
        handling::{Component, CustomId, Failure, Interaction, Reply, turned_page},
        notes::BUTTONS,
        settings::GuildSettings,
        utils::UserId,
        variables::member_variables,
    },
};

/// How the form's ID starts. Who the note is about follows.
pub const NOTE_FORM_ID: &str = "note-add:";

pub const NOTE_FORM: Component = Component {
    id: CustomId::StartsWith(NOTE_FORM_ID),
    run: |app, interaction, settings| Box::pin(add(app, interaction, settings)),
};

async fn add(
    app: &App,
    interaction: &Interaction,
    settings: &GuildSettings,
) -> Result<Reply, Failure> {
    app.discord.defer_reply(interaction, true).await?;
    let (executor, channel_id) = (&interaction.member, interaction.channel_id);
    let refusal = app.command_refusal(settings, executor, channel_id, ADD_NOTE.name);
    if let Some(refusal) = refusal.await? {
        return Ok(refusal);
    }
    let id = interaction.custom_id.trim_start_matches(NOTE_FORM_ID);
    let target = match id.parse() {
        Ok(id) => app.discord.user(id).await?,
        Err(_) => None,
    };
    let missing = || Failure::Other("the note's user can't be found".to_owned());
    let target = target.ok_or_else(missing)?;
    app.add_note(settings, target, interaction.field("content"), executor)
        .await
}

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
