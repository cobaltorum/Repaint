use super::unreadable;
use crate::{app::App, handling::Failure};

pub fn handle(app: &App, data: &str) -> Result<(), Failure> {
    app.access.change(data).map_err(|error| unreadable(&error))
}
