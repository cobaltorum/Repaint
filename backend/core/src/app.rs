//! What features work with.

use std::sync::{Arc, Weak};

use redis::aio::ConnectionManager;
use repaint_database::Database;
use tokio_util::task::TaskTracker;

use crate::{
    commands::PendingTemplate,
    lib::{
        audit_log::AuditLog,
        automod::Automod,
        cache::Cache,
        dashboard,
        deletions::Deletions,
        detection::Detecting,
        discord::Discord,
        error_log::ErrorLog,
        gateway::Pulse,
        handling::{CommandAccess, Prompts, Registration},
        highlights::Highlights,
        infractions::{Following, PendingClear},
        locks::Locks,
        media::{CleanupRules, Media},
        messages::Messages,
        plugins::Plugins,
        purge::Purging,
        quick_actions::QuickActions,
        reports::Reports,
        reviews,
        settings::Settings,
        slowmode::Slowmodes,
        transcripts::Transcripts,
        utils::UserId,
    },
};

/// Everything that's shared.
pub struct App {
    pub access: CommandAccess,
    pub audit: Arc<AuditLog>,
    pub automod: Automod,
    pub cache: Arc<Cache>,
    pub clears: Prompts<PendingClear>,
    pub cleanup_rules: CleanupRules,
    pub dashboard: dashboard::Api,
    pub database: Database,
    pub deletions: Deletions,
    pub detecting: Detecting,
    /// Who can use the commands for developers.
    pub developers: Vec<UserId>,
    pub discord: Arc<Discord>,
    /// Gets files that Discord hosts. It follows no redirects, so it can't be sent elsewhere.
    pub downloads: reqwest::Client,
    pub errors: Arc<ErrorLog>,
    pub following: Following,
    pub highlights: Highlights,
    pub locks: Locks,
    pub media: Media,
    pub messages: Messages,
    /// This itself, for work that goes on after whoever started it.
    pub own: Weak<App>,
    /// Clears of everything that's open, waiting to be confirmed.
    pub open_clears: Prompts<reviews::PendingClear>,
    pub plugins: Plugins,
    pub pulse: Pulse,
    pub purging: Purging,
    /// The Redis the relay uses, for what has to outlast a restart.
    pub redis: ConnectionManager,
    pub registration: Arc<Registration>,
    pub quick_actions: QuickActions,
    pub reports: Reports,
    pub settings: Arc<Settings>,
    pub shard_count: u32,
    pub slowmodes: Slowmodes,
    /// What goes on after its command or event is done. Stopping waits for it.
    pub tasks: TaskTracker,
    /// Wipes of test servers, waiting to be confirmed.
    pub templates: Prompts<PendingTemplate>,
    pub transcripts: Transcripts,
}
