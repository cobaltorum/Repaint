use crate::{
    handling::{Component, CustomId},
    reports::REPORT_FORM,
};

pub const REPORT_FORM_SENT: Component = Component {
    id: CustomId::StartsWith(REPORT_FORM),
    run: |app, interaction, settings| Box::pin(app.finish_report(interaction, settings)),
};
