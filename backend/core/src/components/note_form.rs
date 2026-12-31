use crate::{
    app::App,
    commands::ADD_NOTE,
    handling::{Component, CustomId, Failure, Interaction, Reply},
    settings::GuildSettings,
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
