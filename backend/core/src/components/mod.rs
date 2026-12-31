//! What Repaint's buttons, menus and forms do, one file each.

mod clear_infractions_button;
mod infraction_pages;
mod infraction_search;
mod mass_punish_form;
mod punish_form;

use crate::handling::Component;

/// Every component. The first that matches is used.
pub const ALL: &[&Component] = &[
    &clear_infractions_button::CLEAR_INFRACTIONS_BUTTON,
    &infraction_pages::INFRACTION_PAGES,
    &infraction_search::INFRACTION_SEARCH,
    &mass_punish_form::MASS_PUNISH_FORM,
    &punish_form::PUNISH_FORM_SENT,
];
