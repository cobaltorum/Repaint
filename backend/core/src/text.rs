//! Shortens text the way the TypeScript version does outside of messages.

use repaint_text::length;

/// Room for the note that says how much was left out.
const NOTE_LENGTH: usize = 23;

/// Cuts text that's longer than a limit, and says how much was left out.
pub fn shorten(text: &str, limit: usize) -> String {
    let full = length(text);
    if full <= limit {
        return text.to_owned();
    }
    let kept = limit.saturating_sub(NOTE_LENGTH);
    let units: Vec<u16> = text.encode_utf16().take(kept).collect();
    let text = String::from_utf16_lossy(&units);
    format!("{text}…({} more characters)", full - kept)
}

/// Cuts text that's longer than a limit, without a note.
pub fn cut(text: &str, limit: usize) -> String {
    let units: Vec<u16> = text.encode_utf16().take(limit).collect();
    String::from_utf16_lossy(&units)
}

/// Cuts text to what the title of a form can have.
pub fn form_title(text: &str) -> String {
    cut(text, 45)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn says_how_much_is_missing() {
        assert_eq!(shorten("abc", 3), "abc");
        assert_eq!(shorten(&"a".repeat(40), 30), "aaaaaaa…(33 more characters)");
    }
}
