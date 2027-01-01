use crate::lib::{
    handling::{Component, CustomId},
    infractions::CLEAR_BUTTONS,
    reviews::CLEAR_OPEN_BUTTONS,
};

pub const CLEAR_INFRACTIONS_BUTTON: Component = Component {
    id: CustomId::StartsWith(CLEAR_BUTTONS),
    run: |app, interaction, settings| Box::pin(app.answer_clear(interaction, settings)),
};

pub const CLEAR_OPEN_BUTTON: Component = Component {
    id: CustomId::StartsWith(CLEAR_OPEN_BUTTONS),
    run: |app, interaction, settings| Box::pin(app.answer_clear_open(interaction, settings)),
};
