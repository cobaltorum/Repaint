//! Native Node matchers and the shared work-bounded automod regex engine.

pub mod automod;
pub mod disguises;

#[cfg(feature = "node")]
mod native;

#[cfg(feature = "node")]
pub use native::*;
