//! Repaint's commands, one file each.

mod add_evidence_menu;
mod avatar;
mod ban;
mod clear_infractions;
mod delete_infraction;
mod evidence;
mod help;
mod inspect_infraction;
mod kick;
mod list_infractions;
mod mass_ban;
mod mass_kick;
mod mass_mute;
mod mass_unban;
mod mass_unmute;
mod mass_warn;
mod mute;
mod ping;
mod punish_author_menu;
mod punish_menu;
mod slowmode;
mod unban;
mod unmute;
mod update_infraction_expiration;
mod update_infraction_reason;
mod user_info;
mod user_info_menu;
mod view_infractions_menu;
mod warn;

pub use self::{
    inspect_infraction::INSPECT_INFRACTION, list_infractions::LIST_INFRACTIONS,
    punish_author_menu::PUNISH_AUTHOR, punish_menu::PUNISH,
    view_infractions_menu::VIEW_INFRACTIONS,
};
#[cfg(test)]
mod tests;

use crate::handling::Command;

/// Every command. The settings crate has the same list, with what the dashboard needs.
pub const ALL: &[&Command] = &[
    &add_evidence_menu::ADD_EVIDENCE,
    &avatar::AVATAR,
    &ban::BAN,
    &clear_infractions::CLEAR_INFRACTIONS,
    &delete_infraction::DELETE_INFRACTION,
    &evidence::EVIDENCE,
    &help::HELP,
    &inspect_infraction::INSPECT_INFRACTION,
    &kick::KICK,
    &list_infractions::LIST_INFRACTIONS,
    &mass_ban::MASS_BAN,
    &mass_kick::MASS_KICK,
    &mass_mute::MASS_MUTE,
    &mass_unban::MASS_UNBAN,
    &mass_unmute::MASS_UNMUTE,
    &mass_warn::MASS_WARN,
    &mute::MUTE,
    &ping::PING,
    &punish_author_menu::PUNISH_AUTHOR,
    &punish_menu::PUNISH,
    &slowmode::SLOWMODE,
    &unban::UNBAN,
    &unmute::UNMUTE,
    &update_infraction_expiration::UPDATE_INFRACTION_EXPIRATION,
    &update_infraction_reason::UPDATE_INFRACTION_REASON,
    &user_info::USER_INFO,
    &user_info_menu::USER_INFO_MENU,
    &view_infractions_menu::VIEW_INFRACTIONS,
    &warn::WARN,
];
