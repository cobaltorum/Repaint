use std::sync::Arc;

use repaint_database::parse_record_id;

use crate::{
    app::App,
    ban_requests::{BUTTONS, Review},
    handling::{Component, CustomId, Failure, Interaction, Reply},
    settings::GuildSettings,
};

pub const BAN_REQUEST_BUTTON: Component = Component {
    id: CustomId::StartsWith(BUTTONS),
    run: |app, interaction, settings| Box::pin(run(app, interaction, settings)),
};

async fn run(
    app: &Arc<App>,
    interaction: &Interaction,
    settings: &Arc<GuildSettings>,
) -> Result<Reply, Failure> {
    let read = interaction.custom_id.strip_prefix(BUTTONS);
    let read = read.and_then(|button| {
        let (review, id) = button.split_once(':')?;
        Some((Review::read(review)?, parse_record_id(id)?))
    });
    let unreadable = || Failure::Other("the button can't be read".to_owned());
    let (review, id) = read.ok_or_else(unreadable)?;
    app.answer_ban_request(interaction, settings, id, review)
        .await
}
