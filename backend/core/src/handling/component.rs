use std::sync::Arc;

use futures_util::future::BoxFuture;
use repaint_responses::Kind;

use super::{Failure, Interaction, Place, Reply, run_interaction::send_reply};
use crate::{app::App, components, settings::GuildSettings};

pub type OnComponent = for<'a> fn(
    &'a Arc<App>,
    &'a Arc<Interaction>,
    &'a Arc<GuildSettings>,
) -> BoxFuture<'a, Result<Reply, Failure>>;

/// What happens when someone uses a button, menu or form.
pub struct Component {
    pub id: CustomId,
    pub run: OnComponent,
}

/// Which components it's about, by the ID Repaint gave them.
#[derive(Clone, Copy, Debug)]
pub enum CustomId {
    Is(&'static str),
    /// What follows says what it's for.
    StartsWith(&'static str),
}

impl CustomId {
    fn matches(self, id: &str) -> bool {
        match self {
            Self::Is(name) => id == name,
            Self::StartsWith(start) => id.starts_with(start),
        }
    }
}

/// Runs what a button, menu or form is for, and answers whoever used it. Only they see it.
pub async fn run_component(app: &Arc<App>, interaction: &Arc<Interaction>) -> Result<(), Failure> {
    let settings = app.settings.guild(interaction.guild_id).await?;
    let place = Place {
        guild_id: Some(settings.id),
        ..Place::default()
    };
    let component = components::ALL
        .iter()
        .find(|component| component.id.matches(&interaction.custom_id));

    let result = match component {
        Some(component) => (component.run)(app, interaction, &settings).await,
        None => Err(Failure::Other(format!(
            "Repaint has no component \"{}\"",
            interaction.custom_id
        ))),
    };
    let reply = result.unwrap_or_else(|failure| {
        app.report(
            &failure,
            "An error occurred while executing a component.",
            place,
        )
        .reply("component")
    });

    let error_delay = settings.data.responses.error_delete_after_ms;
    let delete_after = error_delay.filter(|_| reply.kind == Kind::Error);
    send_reply(app, interaction, &settings, reply, true, delete_after).await
}
