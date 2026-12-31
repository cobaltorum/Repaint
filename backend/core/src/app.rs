//! What features work with.

use std::sync::Arc;

use repaint_database::Database;

use crate::{
    cache::Cache,
    discord::Discord,
    error_log::ErrorLog,
    gateway::pulse::Pulse,
    handling::{CommandAccess, Registration},
    media::Media,
    messages::Messages,
    settings::Settings,
};

/// Everything that's shared.
pub struct App {
    pub access: CommandAccess,
    pub cache: Arc<Cache>,
    pub database: Database,
    pub discord: Arc<Discord>,
    pub errors: Arc<ErrorLog>,
    pub media: Media,
    pub messages: Messages,
    pub pulse: Pulse,
    pub registration: Arc<Registration>,
    pub settings: Arc<Settings>,
}
