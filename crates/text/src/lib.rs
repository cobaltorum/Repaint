//! Reads and writes text exactly as the dashboard's JavaScript does, so both agree on what a
//! server owner typed.

mod duration;
mod number;

pub use duration::{format_duration, is_permanent, parse_duration};
pub use number::{format_number, parse_number};

/// How long JavaScript says text is: in UTF-16 units, which is also how Discord counts limits.
/// Most emoji count as two.
pub fn length(text: &str) -> usize {
    text.encode_utf16().count()
}

/// Whether JavaScript counts a character as whitespace, both in `trim` and in a pattern's `\s`.
pub fn is_whitespace(character: char) -> bool {
    // Rust counts U+0085 as whitespace and U+FEFF as text. JavaScript does the opposite.
    character == '\u{feff}' || (character.is_whitespace() && character != '\u{85}')
}

/// Removes the whitespace JavaScript's `trim` removes from both ends.
pub fn trim(text: &str) -> &str {
    text.trim_matches(is_whitespace)
}
