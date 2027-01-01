use crate::lib::{custom_commands, handling::Component};

/// A button, menu or form of one of the server's own commands.
pub const CUSTOM_COMMAND_PROMPT: Component = Component {
    id: "cc",
    run: |app, interaction, settings| Box::pin(custom_commands::press(app, interaction, settings)),
};
