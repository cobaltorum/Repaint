use serde_json::json;
use twilight_model::guild::Permissions;

use crate::{
    app::App,
    lib::{
        cache::Member,
        handling::{Command, Failure, Reply},
        infractions::{evidence_variables, infraction_variables, record_id_option},
        settings::GuildSettings,
        variables::{member_variables, object},
    },
};

pub const INSPECT_INFRACTION: Command = Command {
    name: "inspect-infraction",
    description: "View a stored infraction.",
    category: "Moderation",
    examples: &["123456789012345678"],
    permissions: Some(Permissions::MODERATE_MEMBERS),
    options: Some(|| {
        json!([record_id_option(
            "id",
            "The infraction ID to inspect.",
            true
        )])
    }),
    on_interaction: |app, interaction, settings| {
        Box::pin(async move {
            let id = interaction.record_id("id");
            inspect(app, settings, id, &interaction.member).await
        })
    },
    on_message: Some(|app, message, mut arguments, settings| {
        Box::pin(async move {
            let Some(viewer) = &message.member else {
                return Ok(Reply::none());
            };
            inspect(app, settings, arguments.record_id(), viewer).await
        })
    }),
    ..Command::BASE
};

async fn inspect(
    app: &App,
    settings: &GuildSettings,
    id: Option<i32>,
    viewer: &Member,
) -> Result<Reply, Failure> {
    let mut variables = member_variables("executor", &app.cache, settings.id, viewer);
    let Some(id) = id else {
        return settings.reply("inspect_infraction.id_required", variables);
    };
    let Some(infraction) = app.infraction(settings.id, id).await? else {
        variables.extend(object!({ "infraction_id": id }));
        return settings.reply("inspect_infraction.not_found", variables);
    };

    let (people, evidence) =
        tokio::join!(app.people_of(&infraction), app.evidence_of(settings.id, id));
    let (target, executor) = people?;
    let mut variables = app.describe("executor", settings.id, &executor);
    variables.extend(app.describe("target", settings.id, &target));
    variables.extend(infraction_variables(&infraction));
    variables.extend(evidence_variables("infraction_evidence", &evidence?, 1));

    settings.reply("inspect_infraction.result", variables)
}
