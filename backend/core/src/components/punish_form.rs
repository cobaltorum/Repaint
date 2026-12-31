use crate::{
    handling::{Component, CustomId},
    infractions::{PUNISH_FORM, punish_from_form},
};

pub const PUNISH_FORM_SENT: Component = Component {
    id: CustomId::StartsWith(PUNISH_FORM),
    run: |app, interaction, settings| Box::pin(punish_from_form(app, interaction, settings)),
};
