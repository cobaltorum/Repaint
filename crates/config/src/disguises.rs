//! The disguises a text check can read through.

use crate::rules::{settings, switch};

settings! {
    /// Each only adds ways to match: text is always matched as written too, and a server's own
    /// words are never read as leetspeak or joined together.
    pub struct Disguises {
        /// Reads letters from other alphabets, and styled or full-width ones, as the letters they
        /// imitate. Text written wholly in another alphabet is left as it is.
        pub confusables: bool = switch(false),

        /// Reads past invisible characters, and marks stacked over letters.
        pub hidden_characters: bool = switch(false),

        /// Reads digits and symbols as the letters they stand in for, in words that have a
        /// letter. They're read as lowercase letters, which matters only where casing does.
        pub leetspeak: bool = switch(false),

        /// Reads single letters in a row as one word, and letters split by punctuation. Only
        /// whole words match letters split by punctuation, so expressions don't see those.
        pub spaced_letters: bool = switch(false),
    }
}

impl From<&Disguises> for repaint_pattern::disguises::Disguises {
    fn from(disguises: &Disguises) -> Self {
        Self {
            confusables: disguises.confusables,
            hidden_characters: disguises.hidden_characters,
            leetspeak: disguises.leetspeak,
            spaced_letters: disguises.spaced_letters,
        }
    }
}
