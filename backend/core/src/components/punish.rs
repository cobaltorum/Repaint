use crate::lib::{
    handling::{Component, CustomId},
    infractions::{MASS_FORM, PUNISH_FORM, punish_all, punish_from_form},
};

pub const PUNISH_FORM_SENT: Component = Component {
    id: CustomId::StartsWith(PUNISH_FORM),
    run: |app, interaction, settings| Box::pin(punish_from_form(app, interaction, settings)),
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
