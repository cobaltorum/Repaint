use crate::{
    handling::{Component, CustomId},
    infractions::CLEAR_BUTTONS,
};

pub const CLEAR_INFRACTIONS_BUTTON: Component = Component {
    id: CustomId::StartsWith(CLEAR_BUTTONS),
    run: |app, interaction, settings| Box::pin(app.answer_clear(interaction, settings)),
};
