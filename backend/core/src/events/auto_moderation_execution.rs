use std::sync::Arc;

use super::read;
use crate::{
    app::App,
    lib::{
        automod::Execution,
        handling::{Failure, Place},
    },
};

pub async fn handle(app: &Arc<App>, data: &str) -> Result<(), Failure> {
    let execution: Execution = read(data)?;
    let result = async {
        let settings = app.settings.guild(execution.guild_id).await?;
        app.follow_native_rule(&settings, &execution).await
    };
    if let Err(failure) = result.await {
        let place = Place {
            channel_id: execution.channel_id,
            rule_id: Some(&execution.rule_id),
            ..Place::member(execution.guild_id, execution.user_id)
        };
        app.report(&failure, "Process a native automod execution.", place);
    }

    Ok(())
}
