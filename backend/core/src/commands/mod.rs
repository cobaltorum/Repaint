//! Repaint's commands. A menu command is in the file of the command it belongs to.

mod avatar;
mod ban;
mod clear_infractions;
mod clear_open;
mod delete_infraction;
mod evidence;
mod help;
mod highlights;
mod inspect_infraction;
mod kick;
mod list_infractions;
mod lock;
mod lockdown;
mod mass_punish;
mod mute;
mod nickname;
mod note;
mod ping;
mod process;
mod punish_menus;
mod purge;
mod quick;
mod reports;
mod request;
mod search_messages;
mod slowmode;
mod template;
mod unban;
mod unmute;
mod update_infraction;
mod user_info;
mod warn;

use crate::lib::handling::Command;
pub use highlights::HIGHLIGHTS;
pub use inspect_infraction::INSPECT_INFRACTION;
pub use list_infractions::{LIST_INFRACTIONS, VIEW_INFRACTIONS};
pub use note::ADD_NOTE;
pub use punish_menus::{PUNISH, PUNISH_AUTHOR};
pub use purge::{PURGE_FROM_HERE, PURGE_USER_FROM_HERE};
pub use request::REQUEST_BAN;
pub use template::{PendingTemplate, TEMPLATE_BUTTON};
pub use user_info::show_user_info;

/// The commands only Repaint's developers can use, by everything they're called. Servers don't see
/// or configure them.
pub const DEVELOPER: &[(&str, &Command)] = &[
    ("process", &process::PROCESS),
    ("stats", &process::PROCESS),
    ("template", &template::TEMPLATE),
];

/// Every command. The settings crate has the same list, with what the dashboard needs.
pub const ALL: &[&Command] = &[
    &evidence::ADD_EVIDENCE,
    &note::ADD_NOTE,
    &avatar::AVATAR,
    &ban::BAN,
    &clear_open::CLEAR_BAN_REQUESTS,
    &clear_infractions::CLEAR_INFRACTIONS,
    &clear_open::CLEAR_REPORTS,
    &delete_infraction::DELETE_INFRACTION,
    &evidence::EVIDENCE,
    &help::HELP,
    &highlights::HIGHLIGHTS,
    &inspect_infraction::INSPECT_INFRACTION,
    &kick::KICK,
    &list_infractions::LIST_INFRACTIONS,
    &lock::LOCK,
    &lockdown::LOCKDOWN,
    &mass_punish::MASS_BAN,
    &mass_punish::MASS_KICK,
    &mass_punish::MASS_MUTE,
    &mass_punish::MASS_UNBAN,
    &mass_punish::MASS_UNMUTE,
    &mass_punish::MASS_WARN,
    &mute::MUTE,
    &nickname::NICKNAME,
    &note::NOTE,
    &ping::PING,
    &punish_menus::PUNISH_AUTHOR,
    &punish_menus::PUNISH,
    &purge::PURGE,
    &purge::PURGE_FROM_HERE,
    &purge::PURGE_USER_FROM_HERE,
    &quick::QUICK,
    &reports::REPORT_MESSAGE,
    &reports::REPORTS,
    &request::REQUEST,
    &request::REQUEST_BAN,
    &search_messages::SEARCH_MESSAGES,
    &slowmode::SLOWMODE,
    &unban::UNBAN,
    &lock::UNLOCK,
    &unmute::UNMUTE,
    &update_infraction::UPDATE_INFRACTION_EXPIRATION,
    &update_infraction::UPDATE_INFRACTION_REASON,
    &user_info::USER_INFO,
    &user_info::USER_INFO_MENU,
    &list_infractions::VIEW_INFRACTIONS,
    &warn::WARN,
];
