//! Patterns written by server owners, held to Repaint's memory limits.

use crate::matcher::{MatchOptions, Matcher, PatternCaptures, PatternError, PatternMatch};

/// The most memory one pattern may need once compiled, in bytes.
const MAX_PATTERN_MEMORY: usize = 256 * 1024;

/// The most memory patterns compiled together may need, in bytes. Past it they're split up.
const MAX_MATCHER_MEMORY: usize = 1024 * 1024;

/// The most patterns compiled together.
const MAX_PATTERNS_PER_MATCHER: usize = 512;

/// One compiled regular expression.
#[derive(Debug)]
pub struct Pattern(Matcher);

impl Pattern {
    /// Compiles a pattern.
    ///
    /// # Errors
    ///
    /// Returns an error when the pattern is invalid, not supported, or needs too much memory.
    pub fn new(source: &str, options: MatchOptions) -> Result<Self, PatternError> {
        Matcher::new(&[source.to_owned()], options, false, MAX_PATTERN_MEMORY).map(Self)
    }

    /// Finds the first match and what each of its groups matched.
    pub fn captures(&self, input: &str) -> Option<PatternCaptures> {
        self.0.captures(input)
    }

    pub fn is_match(&self, input: &str) -> bool {
        self.0.is_match(input)
    }

    /// Roughly how many bytes the compiled pattern holds.
    pub fn memory_usage(&self) -> usize {
        self.0.memory_usage()
    }
}

/// Many regular expressions, compiled into as few matchers as the limits allow.
#[derive(Debug)]
pub struct PatternSet {
    /// Each matcher, with the position of its first pattern.
    matchers: Vec<(usize, Matcher)>,
}

impl PatternSet {
    /// Compiles patterns to find any one that matches.
    ///
    /// # Errors
    ///
    /// Returns an error when there are no patterns, or one is invalid, not supported, or needs
    /// too much memory.
    pub fn any(patterns: &[String], options: MatchOptions) -> Result<Self, PatternError> {
        Self::compile(patterns, options, false)
    }

    /// Compiles patterns to find every one that matches.
    ///
    /// # Errors
    ///
    /// The same as [`PatternSet::any`].
    pub fn all(patterns: &[String], options: MatchOptions) -> Result<Self, PatternError> {
        Self::compile(patterns, options, true)
    }

    fn compile(
        patterns: &[String],
        options: MatchOptions,
        match_all: bool,
    ) -> Result<Self, PatternError> {
        let mut matchers = Vec::new();

        if patterns.is_empty() {
            compile_into(&mut matchers, patterns, 0, options, match_all)?;
        }
        for (index, group) in patterns.chunks(MAX_PATTERNS_PER_MATCHER).enumerate() {
            let offset = index * MAX_PATTERNS_PER_MATCHER;
            compile_into(&mut matchers, group, offset, options, match_all)?;
        }

        Ok(Self { matchers })
    }

    pub fn is_match(&self, input: &str) -> bool {
        self.matchers
            .iter()
            .any(|(_, matcher)| matcher.is_match(input))
    }

    /// Finds one pattern that matches, and what it matched.
    pub fn find(&self, input: &str) -> Option<PatternMatch> {
        self.matchers.iter().find_map(|(offset, matcher)| {
            let mut found = matcher.find(input)?;
            found.pattern_index += offset;
            Some(found)
        })
    }

    /// The positions of every pattern that matches, in order. Only for a set made with
    /// [`PatternSet::all`].
    pub fn matching_patterns(&self, input: &str) -> Vec<usize> {
        self.matchers
            .iter()
            .flat_map(|(offset, matcher)| {
                matcher
                    .matching_patterns(input)
                    .into_iter()
                    .map(move |index| offset + index)
            })
            .collect()
    }

    /// Roughly how many bytes the compiled patterns hold.
    pub fn memory_usage(&self) -> usize {
        self.matchers
            .iter()
            .map(|(_, matcher)| matcher.memory_usage())
            .sum()
    }
}

/// Compiles patterns together, or in halves when they don't fit, down to one at a time.
fn compile_into(
    matchers: &mut Vec<(usize, Matcher)>,
    patterns: &[String],
    offset: usize,
    options: MatchOptions,
    match_all: bool,
) -> Result<(), PatternError> {
    match Matcher::new(patterns, options, match_all, MAX_MATCHER_MEMORY) {
        Ok(matcher) => matchers.push((offset, matcher)),
        Err(error) if patterns.len() <= 1 => return Err(error),
        Err(_) => {
            let middle = patterns.len().div_ceil(2);
            let (first, second) = patterns.split_at(middle);

            compile_into(matchers, first, offset, options, match_all)?;
            compile_into(matchers, second, offset + middle, options, match_all)?;
        }
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keeps_positions_across_matchers() {
        let patterns: Vec<String> = (0..1_100)
            .map(|index| format!("word{index:04}x+"))
            .collect();
        let set = PatternSet::all(&patterns, MatchOptions::default()).unwrap();

        assert!(set.matchers.len() > 2);
        assert_eq!(
            set.matching_patterns("word1099x word0000x word0513x"),
            [0, 513, 1099]
        );
        assert_eq!(set.find("a word0700xx").unwrap().pattern_index, 700);
        assert!(!set.is_match("word"));
    }

    #[test]
    fn reports_the_broken_pattern() {
        assert!(PatternSet::any(&["fine".into(), "(".into()], MatchOptions::default()).is_err());
        assert!(PatternSet::any(&[], MatchOptions::default()).is_err());
        assert!(Pattern::new("(?=lookahead)", MatchOptions::default()).is_err());
    }
}
