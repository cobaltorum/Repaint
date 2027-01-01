use std::sync::Arc;

use repaint_config::guild::ServerEvent;
use serde::Deserialize;

use super::{channel, read};
use crate::{
    app::App,
    lib::{cache::Change, handling::Failure},
};

#[derive(Deserialize)]
struct Payload {
    /// Not set when Repaint was only added to it.
    #[serde(default)]
    newly_created: bool,
}

pub async fn handle(app: &Arc<App>, data: &str, change: &Change) -> Result<(), Failure> {
    if !read::<Payload>(data)?.newly_created {
        return Ok(());
    }
    channel::handle(app, ServerEvent::Create, data, change).await
}
