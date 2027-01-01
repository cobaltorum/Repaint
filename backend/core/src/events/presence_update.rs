//! Hears members' custom statuses. Presences only arrive where the relay reads those, cut down to
//! them.

use super::read;
use crate::{
    app::App,
    lib::{detection::Presence, handling::Failure},
};

pub fn handle(app: &App, data: &str) -> Result<(), Failure> {
    app.presence_changed(&read::<Presence>(data)?);
    Ok(())
}
