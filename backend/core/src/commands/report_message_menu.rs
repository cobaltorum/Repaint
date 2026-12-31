use crate::handling::Command;

pub const REPORT_MESSAGE: Command = Command {
    name: "Report Message",
    description: "Report a message to the server moderators.",
    category: "Moderation",
    answers_itself: true,
    on_interaction: |app, interaction, settings| Box::pin(app.start_report(interaction, settings)),
    ..Command::BASE
};
