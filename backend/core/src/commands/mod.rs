//! Repaint's commands, one file each.

mod add_evidence_menu;
mod add_note_menu;
mod avatar;
mod ban;
mod clear_ban_requests;
mod clear_infractions;
mod clear_reports;
mod delete_infraction;
mod evidence;
mod help;
mod highlights;
mod inspect_infraction;
mod kick;
mod list_infractions;
mod lock;
mod lockdown;
mod mass_ban;
mod mass_kick;
mod mass_mute;
mod mass_unban;
mod mass_unmute;
mod mass_warn;
mod mute;
mod nickname;
mod note;
mod ping;
mod punish_author_menu;
mod punish_menu;
mod purge;
mod purge_from_here_menu;
mod purge_user_from_here_menu;
mod quick;
mod report_message_menu;
mod reports;
mod request;
mod request_ban_menu;
mod search_messages;
mod slowmode;
#[cfg(test)]
mod tests;
mod unban;
mod unlock;
mod unmute;
mod update_infraction_expiration;
mod update_infraction_reason;
mod user_info;
mod user_info_menu;
mod view_infractions_menu;
mod warn;

pub use self::{
    add_note_menu::ADD_NOTE, highlights::HIGHLIGHTS, inspect_infraction::INSPECT_INFRACTION,
    list_infractions::LIST_INFRACTIONS, punish_author_menu::PUNISH_AUTHOR, punish_menu::PUNISH,
    purge_from_here_menu::PURGE_FROM_HERE, purge_user_from_here_menu::PURGE_USER_FROM_HERE,
    request_ban_menu::REQUEST_BAN, user_info::show_user_info,
    view_infractions_menu::VIEW_INFRACTIONS,
};
use crate::handling::Command;

/// Every command. The settings crate has the same list, with what the dashboard needs.
pub const ALL: &[&Command] = &[
    &add_evidence_menu::ADD_EVIDENCE,
    &add_note_menu::ADD_NOTE,
    &avatar::AVATAR,
    &ban::BAN,
    &clear_ban_requests::CLEAR_BAN_REQUESTS,
    &clear_infractions::CLEAR_INFRACTIONS,
    &clear_reports::CLEAR_REPORTS,
    &delete_infraction::DELETE_INFRACTION,
    &evidence::EVIDENCE,
    &help::HELP,
    &highlights::HIGHLIGHTS,
    &inspect_infraction::INSPECT_INFRACTION,
    &kick::KICK,
    &list_infractions::LIST_INFRACTIONS,
    &lock::LOCK,
    &lockdown::LOCKDOWN,
    &mass_ban::MASS_BAN,
    &mass_kick::MASS_KICK,
    &mass_mute::MASS_MUTE,
    &mass_unban::MASS_UNBAN,
    &mass_unmute::MASS_UNMUTE,
    &mass_warn::MASS_WARN,
    &mute::MUTE,
    &nickname::NICKNAME,
    &note::NOTE,
    &ping::PING,
    &punish_author_menu::PUNISH_AUTHOR,
    &punish_menu::PUNISH,
    &purge::PURGE,
    &purge_from_here_menu::PURGE_FROM_HERE,
    &purge_user_from_here_menu::PURGE_USER_FROM_HERE,
    &quick::QUICK,
    &report_message_menu::REPORT_MESSAGE,
    &reports::REPORTS,
    &request::REQUEST,
    &request_ban_menu::REQUEST_BAN,
    &search_messages::SEARCH_MESSAGES,
    &slowmode::SLOWMODE,
    &unban::UNBAN,
    &unlock::UNLOCK,
    &unmute::UNMUTE,
    &update_infraction_expiration::UPDATE_INFRACTION_EXPIRATION,
    &update_infraction_reason::UPDATE_INFRACTION_REASON,
    &user_info::USER_INFO,
    &user_info_menu::USER_INFO_MENU,
    &view_infractions_menu::VIEW_INFRACTIONS,
    &warn::WARN,
];
