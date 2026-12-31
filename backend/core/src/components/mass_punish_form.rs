use crate::{
    handling::{Component, CustomId},
    infractions::{MASS_FORM, punish_all},
};

pub const MASS_PUNISH_FORM: Component = Component {
    id: CustomId::StartsWith(MASS_FORM),
    run: |app, interaction, settings| {
        Box::pin(async move {
            let name = interaction.custom_id.trim_start_matches(MASS_FORM);
            let is_private = settings.is_private(name);
            app.discord.defer_reply(interaction, is_private).await?;
            let list = interaction.field("list").unwrap_or_default();
            let (executor, channel_id) = (&interaction.member, interaction.channel_id);
            punish_all(app, settings, name, list, executor, channel_id).await
        })
    },
};
