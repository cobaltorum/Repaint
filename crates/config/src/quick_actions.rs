//! Muting and purging by reacting to a message.

use std::collections::HashSet;

use serde_json::Value;

use crate::actions::at;
use crate::rules::{Issues, choices, id, ids, int, list, settings, switch};

settings! {
    pub struct QuickActions {
        /// How many of each kind one member can set up.
        pub max_actions_per_user: i64 = int().positive().most(100.0).default(10),
        pub mutes: QuickMutes = QuickMutes::rule().filled(),
        pub purges: QuickPurges = QuickPurges::rule().filled(),
    }

    pub struct QuickMutes {
        pub enabled: bool = switch(false),
        /// The most messages a quick mute can purge.
        pub purge_limit: i64 = int().between(0, 500).default(100),
        /// Whether the purge's transcript is added to the mute's evidence.
        pub purge_evidence: bool = switch(true),
        pub ..access: QuickActionAccess,
    }

    pub struct QuickPurges {
        pub enabled: bool = switch(false),
        /// The most messages one can purge.
        pub maximum: i64 = int().positive().most(500.0).default(100),
        pub ..access: QuickActionAccess,
    }

    pub struct QuickActionAccess {
        /// Roles whose members can set up and use them.
        pub allowed_roles: Vec<String> = ids().or_empty(),

        /// Where they work.
        pub channel_scopes: Vec<ChannelScope> = list(ChannelScope::rule())
            .check(check_scopes)
            .or_empty(),

        /// Whether using one also takes its Discord permission: Timeout Members for mutes, and
        /// Manage Messages in the channel for purges.
        pub require_discord_permissions: bool = switch(false),
    }

    pub struct ChannelScope {
        /// A channel, thread or category.
        pub channel_id: String = id(),
        pub r#type: ScopeKind = ScopeKind::rule(),
    }
}

choices! {
    pub enum ScopeKind {
        Include,
        Exclude,
    }
}

fn check_scopes(scopes: &Value, issues: &mut Issues) {
    let mut seen = HashSet::new();
    for (index, scope) in scopes.as_array().into_iter().flatten().enumerate() {
        if !seen.insert(&scope["channel_id"]) {
            issues.add(
                at![index, "channel_id"],
                "A channel may only appear in one quick-action scope.",
            );
        }
    }
}
