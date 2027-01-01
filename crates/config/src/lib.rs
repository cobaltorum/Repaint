//! Every setting: its type, its default, its limits and what's checked about it.
//!
//! Each feature's settings are in a module of their own. [`Settings::read`] checks settings from
//! outside and fills in what's missing.

mod actions;
pub mod automod;
pub mod commands;
pub mod custom_commands;
pub mod detection;
pub mod dictionaries;
pub mod expressions;
pub mod guild;
pub mod instance;
pub mod moderation;
pub mod plugins;
mod rules;
pub mod tiers;

pub use actions::{
    AUTOMOD_VARIABLES, ChangeRoles, Delivery, INFRACTION_VARIABLES, MAX_MESSAGE_DELETE_DELAY,
    MAX_MUTE_DURATION, MAX_TIMER_DELAY, MIN_MUTE_DURATION, Need, NeededPermission, Plain,
    ReplyDelivery, Requirement, SetRoles, referenced_variable, resolve_id,
};
pub use dictionaries::{Contents, DictionaryUse, read_dictionaries};
pub use guild::Guild;
pub use rules::{Issue, PathPart, Rule, Settings, initial, json_number, outline, revision};
