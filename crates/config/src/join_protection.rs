//! Checks on new members.

use crate::dictionaries::dictionary_ids;
use crate::disguises::Disguises;
use crate::rules::{choices, ids, int, settings, switch};

settings! {
    pub struct JoinProtection {
        pub screen_joins: bool = switch(false),

        /// The youngest account that can join, in milliseconds.
        pub minimum_account_age_ms: Option<i64> =
            int().between(60_000, 365 * 86_400_000).or_null(),

        /// Whether accounts need a profile picture.
        pub require_avatar: bool = switch(false),

        /// Patterns that usernames and display names can't match.
        pub blocked_username_pattern_dictionaries: Vec<String> = dictionary_ids().or_empty(),
        pub ..disguises: Disguises,

        pub screening_action: ScreeningAction =
            ScreeningAction::rule().default(ScreeningAction::Kick),

        /// The roles given when the action adds roles.
        pub screening_roles: Vec<String> = ids().at_most(10).or_empty(),
    }
}

choices! {
    /// What happens to a member who fails. Every one of them is logged either way.
    pub enum ScreeningAction {
        None,
        AddRoles,
        Kick,
        Ban,
    }
}
