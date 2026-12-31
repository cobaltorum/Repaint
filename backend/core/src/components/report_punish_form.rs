use crate::{
    handling::{Component, CustomId},
    reports::PUNISH_FORM,
};

pub const REPORT_PUNISH_FORM: Component = Component {
    id: CustomId::StartsWith(PUNISH_FORM),
    run: |app, interaction, settings| Box::pin(app.punish_from_report(interaction, settings)),
};
