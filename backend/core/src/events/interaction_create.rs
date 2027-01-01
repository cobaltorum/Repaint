use std::sync::Arc;

use super::unreadable;
use crate::{
    app::App,
    lib::handling::{
        Failure, Interaction, InteractionKind, Place, run_component, run_interaction, suggest,
    },
};

pub async fn handle(app: &Arc<App>, data: &str) -> Result<(), Failure> {
    let interaction = Interaction::read(data).map_err(|error| unreadable(&error))?;
    let Some(interaction) = interaction.map(Arc::new) else {
        return Ok(());
    };

    let result = match interaction.kind {
        InteractionKind::Command => run_interaction(app, &interaction).await,
        InteractionKind::Autocomplete => suggest(app, &interaction).await,
        InteractionKind::Component | InteractionKind::Modal => {
            run_component(app, &interaction).await
        }
    };

    if let Err(failure) = result {
        let place = Place {
            guild_id: Some(interaction.guild_id),
            channel_id: interaction.channel_id,
            ..Place::default()
        };
        app.report(&failure, "Handle a Discord interaction.", place);
    }

    Ok(())
}
