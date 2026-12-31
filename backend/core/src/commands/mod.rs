//! Repaint's commands, one file each.

mod avatar;
mod help;
mod ping;
mod slowmode;
mod user_info;
mod user_info_menu;

use crate::handling::Command;

/// Every command. The settings crate has the same list, with what the dashboard needs.
pub const ALL: &[&Command] = &[
    &avatar::AVATAR,
    &help::HELP,
    &ping::PING,
    &slowmode::SLOWMODE,
    &user_info::USER_INFO,
    &user_info_menu::USER_INFO_MENU,
];
