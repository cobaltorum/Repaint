//! Members asking moderators to ban someone.

use crate::logging::Webhook;
use crate::reminders::Reminder;
use crate::rules::{ids, int, list, settings, switch, text};

settings! {
    pub struct BanRequests {
        pub enabled: bool = switch(false),

        /// Where requests are reviewed.
        pub webhook: Option<Webhook> = Webhook::rule().or_null(),

        /// Whether the member is timed out while a request about them waits.
        pub automatically_timeout: bool = switch(false),

        pub enforce_submission_reason: bool = switch(true),
        pub enforce_deny_reason: bool = switch(true),

        /// Whether the member is told before an accepted request bans them.
        pub notify_target: bool = switch(true),

        /// Whether the requester is told how it went.
        pub notify_requester: bool = switch(true),

        /// Roles whose members can't be requested.
        pub immune_roles: Vec<String> = list(text()).or_empty(),

        /// Who a new request pings: role IDs, `here` and `everyone`.
        pub notify_roles: Vec<String> = list(text()).or_empty(),

        /// The only roles whose members can review. Discord permissions don't let anyone.
        pub reviewer_roles: Vec<String> = ids().or_empty(),

        /// Whether reviewing also takes what banning someone yourself would: the command, such
        /// as /ban, and its Discord permission.
        pub require_discord_permissions: bool = switch(false),

        /// Whether a reviewed request's message is deleted instead of updated.
        pub delete_submission_on_review: bool = switch(false),

        /// How much message history an accepted request deletes.
        pub delete_message_seconds: Option<i64> = int().between(0, 604_800).or_null(),

        pub reminder: Reminder = Reminder::rule().filled(),
    }
}
