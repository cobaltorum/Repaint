//! Repaint's commands, one file each.

mod avatar;
mod ban;
mod help;
mod kick;
mod mute;
mod ping;
mod slowmode;
mod unban;
mod unmute;
mod user_info;
mod user_info_menu;
mod warn;

use crate::handling::Command;

/// Every command. The settings crate has the same list, with what the dashboard needs.
pub const ALL: &[&Command] = &[
    &avatar::AVATAR,
    &ban::BAN,
    &help::HELP,
    &kick::KICK,
    &mute::MUTE,
    &ping::PING,
    &slowmode::SLOWMODE,
    &unban::UNBAN,
    &unmute::UNMUTE,
    &user_info::USER_INFO,
    &user_info_menu::USER_INFO_MENU,
    &warn::WARN,
];
