//! What Repaint's buttons, menus and forms do, one file each.

mod ban_request_button;
mod ban_request_denial;
mod ban_request_form;
mod clear_infractions_button;
mod clear_open_button;
mod custom_command_prompt;
mod infraction_pages;
mod infraction_search;
mod mass_punish_form;
mod message_action;
mod note_form;
mod note_pages;
mod punish_form;
mod purge_button;
mod purge_from_button;
mod report_form;
mod report_menu;
mod report_punish_form;
mod report_search;

use crate::handling::Component;
pub use note_form::NOTE_FORM_ID;

/// Every component. The first that matches is used.
pub const ALL: &[&Component] = &[
    &ban_request_button::BAN_REQUEST_BUTTON,
    &ban_request_denial::BAN_REQUEST_DENIAL,
    &ban_request_form::BAN_REQUEST_FORM,
    &clear_infractions_button::CLEAR_INFRACTIONS_BUTTON,
    &clear_open_button::CLEAR_OPEN_BUTTON,
    &custom_command_prompt::CUSTOM_COMMAND_PROMPT,
    &infraction_pages::INFRACTION_PAGES,
    &infraction_search::INFRACTION_SEARCH,
    &mass_punish_form::MASS_PUNISH_FORM,
    &message_action::MESSAGE_ACTION_BUTTON,
    &message_action::MESSAGE_ACTION_MENU,
    &note_form::NOTE_FORM,
    &note_pages::NOTE_PAGES,
    &punish_form::PUNISH_FORM_SENT,
    &purge_button::PURGE_BUTTON,
    &purge_from_button::PURGE_FROM_BUTTON,
    &report_form::REPORT_FORM_SENT,
    &report_menu::REPORT_MENU,
    &report_punish_form::REPORT_PUNISH_FORM,
    &report_search::REPORT_SEARCH,
];
