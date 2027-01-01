use crate::lib::{detection::CASE_PUNISH_FORM, handling::Component};

pub const CASE_PUNISHMENT_FORM: Component = Component {
    id: CASE_PUNISH_FORM,
    run: |app, interaction, settings| Box::pin(app.punish_from_case(interaction, settings)),
};
