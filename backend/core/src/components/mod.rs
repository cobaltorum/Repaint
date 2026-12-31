//! What Repaint's buttons, menus and forms do, one file each.

mod clear_infractions_button;
mod infraction_pages;
mod infraction_search;
mod mass_punish_form;
mod note_form;
mod note_pages;
mod punish_form;
mod purge_button;
mod purge_from_button;

use crate::handling::Component;
pub use note_form::NOTE_FORM_ID;

/// Every component. The first that matches is used.
pub const ALL: &[&Component] = &[
    &clear_infractions_button::CLEAR_INFRACTIONS_BUTTON,
    &infraction_pages::INFRACTION_PAGES,
    &infraction_search::INFRACTION_SEARCH,
    &mass_punish_form::MASS_PUNISH_FORM,
    &note_form::NOTE_FORM,
    &note_pages::NOTE_PAGES,
    &punish_form::PUNISH_FORM_SENT,
    &purge_button::PURGE_BUTTON,
    &purge_from_button::PURGE_FROM_BUTTON,
];
