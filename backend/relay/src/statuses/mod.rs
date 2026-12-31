//! Members' custom statuses, for the servers that have them checked. Discord only sends them
//! together with everything else about who's online, so nearly all of that is left out here.

mod filter;
mod lists;

pub use filter::{Filter, Filtered};
pub use lists::Statuses;
