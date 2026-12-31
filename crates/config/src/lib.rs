//! Every setting: its type, its default, its limits and what's checked about it.
//!
//! Each feature's settings are in a module of their own. [`Settings::read`] checks settings from
//! outside and fills in what's missing.

mod actions;
pub mod automod;
pub mod ban_requests;
pub mod commands;
pub mod custom_commands;
pub mod dashboard;
pub mod detection;
pub mod dictionaries;
mod dictionary_checks;
pub mod disguises;
pub mod expressions;
mod guild;
pub mod highlights;
pub mod infractions;
pub mod instance;
pub mod join_protection;
pub mod lockdown;
pub mod logging;
mod plan_limits;
pub mod plugins;
pub mod quick_actions;
pub mod reminders;
pub mod reports;
mod requirements;
pub mod responses;
mod revision;
mod rules;
pub mod slowmode;
pub mod storage;
pub mod thresholds;
pub mod tiers;
pub mod transcripts;
pub mod user;
mod variables;
mod webhooks;

pub use actions::{
    AUTOMOD_VARIABLES, ChangeRoles, Delivery, INFRACTION_VARIABLES, MAX_MESSAGE_DELETE_DELAY,
    MAX_MUTE_DURATION, MAX_TIMER_DELAY, MIN_MUTE_DURATION, Plain, ReplyDelivery, SetRoles,
    referenced_variable, resolve_id,
};
pub use dictionary_checks::{Contents, DictionaryUse, read_dictionaries};
pub use guild::Guild;
pub use requirements::{Need, NeededPermission, Requirement};
pub use revision::revision;
pub use rules::{Issue, PathPart, Rule, Settings, initial, json_number};
