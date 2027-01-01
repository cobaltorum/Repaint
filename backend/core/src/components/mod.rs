//! What Repaint's buttons, menus and forms do, one file for each feature.

mod ban_requests;
mod clear;
mod custom_command_prompt;
mod detection;
mod infractions;
mod message_action;
mod notes;
mod punish;
mod purge;
mod reports;

use crate::{commands::TEMPLATE_BUTTON, lib::handling::Component};
pub use notes::NOTE_FORM_ID;

/// Every component. The first that matches is used.
pub const ALL: &[&Component] = &[
    &ban_requests::BAN_REQUEST_BUTTON,
    &ban_requests::BAN_REQUEST_DENIAL,
    &ban_requests::BAN_REQUEST_FORM,
    &clear::CLEAR_INFRACTIONS_BUTTON,
    &clear::CLEAR_OPEN_BUTTON,
    &custom_command_prompt::CUSTOM_COMMAND_PROMPT,
    &detection::CASE_PUNISHMENT_FORM,
    &infractions::INFRACTION_PAGES,
    &infractions::INFRACTION_SEARCH,
    &punish::MASS_PUNISH_FORM,
    &message_action::MESSAGE_ACTION_BUTTON,
    &message_action::MESSAGE_ACTION_MENU,
    &notes::NOTE_FORM,
    &notes::NOTE_PAGES,
    &punish::PUNISH_FORM_SENT,
    &purge::PURGE_BUTTON,
    &purge::PURGE_FROM_BUTTON,
    &reports::REPORT_FORM_SENT,
    &reports::REPORT_MENU,
    &reports::REPORT_PUNISH_FORM,
    &reports::REPORT_SEARCH,
    &TEMPLATE_BUTTON,
];
