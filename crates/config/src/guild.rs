use serde_json::json;

use crate::automod::Automod;
use crate::ban_requests::BanRequests;
use crate::commands::Commands;
use crate::dashboard::Dashboard;
use crate::detection::Detection;
use crate::dictionaries::{Dictionary, dictionaries};
use crate::highlights::Highlights;
use crate::infractions::Infractions;
use crate::join_protection::JoinProtection;
use crate::lockdown::Lockdown;
use crate::logging::Logging;
use crate::quick_actions::QuickActions;
use crate::reports::MessageReports;
use crate::responses::Responses;
use crate::rules::settings;
use crate::slowmode::AdaptiveSlowmode;
use crate::storage::Storage;
use crate::transcripts::Transcripts;

settings! {
    /// Everything a server can set.
    pub struct Guild {
        pub logging: Logging = Logging::rule().filled(),
        pub transcripts: Transcripts = Transcripts::rule().filled(),
        pub dashboard: Dashboard = Dashboard::rule().filled(),
        pub automod: Automod = Automod::rule().filled(),
        pub infractions: Infractions = Infractions::rule().filled(),
        pub ban_requests: BanRequests = BanRequests::rule().filled(),
        pub message_reports: MessageReports = MessageReports::rule().filled(),
        pub commands: Commands = Commands::rule_with_old().filled(),
        pub highlights: Highlights = Highlights::rule().filled(),
        pub quick_actions: QuickActions = QuickActions::rule().filled(),
        pub lockdown: Lockdown = Lockdown::rule().filled(),
        pub join_protection: JoinProtection = JoinProtection::rule().filled(),
        pub adaptive_slowmode: AdaptiveSlowmode = AdaptiveSlowmode::rule().filled(),
        pub storage: Storage = Storage::rule().filled(),
        pub detection: Detection = Detection::rule().filled(),
        pub responses: Responses = Responses::rule()
            .default(json!({ "error_delete_after_ms": null, "overrides": [] })),
        pub dictionaries: Vec<Dictionary> = dictionaries(),
    }
}
