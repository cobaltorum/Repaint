use crate::{
    handling::{Component, CustomId},
    reviews::CLEAR_BUTTONS,
};

pub const CLEAR_OPEN_BUTTON: Component = Component {
    id: CustomId::StartsWith(CLEAR_BUTTONS),
    run: |app, interaction, settings| Box::pin(app.answer_clear_open(interaction, settings)),
};
