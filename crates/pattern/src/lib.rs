//! Finds the words and regular expressions server owners write, within limits that keep one
//! pattern from slowing everyone down.

pub mod automod;
pub mod disguises;
mod matcher;
mod set;

pub use matcher::{
    MatchOptions, PatternCaptures, PatternError, PatternGroup, PatternMatch, WordMatcher,
};
pub use set::{Pattern, PatternSet};
