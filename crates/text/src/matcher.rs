//! Memory-bounded matching of regular expressions and plain text.

use std::{collections::HashSet, fmt};

use aho_corasick::{AhoCorasick, AhoCorasickBuilder, MatchKind as AhoCorasickMatchKind};
use regex_automata::{Input, MatchKind, PatternSet as MatchedPatterns, meta::Regex, util::syntax};
use regex_syntax::{
    ParserBuilder,
    hir::{
        Hir, HirKind,
        literal::{ExtractKind, Extractor, Seq},
    },
};

const NFA_SIZE_LIMIT: usize = 8 * 1024 * 1024;
const ONE_PASS_SIZE_LIMIT: usize = 1024 * 1024;
const DFA_SIZE_LIMIT: usize = 2 * 1024 * 1024;
const HYBRID_CACHE_CAPACITY: usize = 512 * 1024;

/// Why patterns couldn't be compiled, in words a server owner can read.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PatternError(String);

impl fmt::Display for PatternError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(&self.0)
    }
}

impl std::error::Error for PatternError {}

type Result<T> = std::result::Result<T, PatternError>;

/// How patterns match.
#[derive(Clone, Copy, Debug, Default)]
pub struct MatchOptions {
    /// Ignores letter case, in every alphabet.
    pub case_insensitive: bool,
    /// Lets a dot match line breaks.
    pub dot_all: bool,
    /// Makes anchors match at the start and end of every line.
    pub multi_line: bool,
}

/// Text found by a pattern. The positions are in bytes.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PatternMatch {
    /// The pattern's position in the list it was compiled from.
    pub pattern_index: usize,
    pub start: usize,
    pub end: usize,
    pub value: String,
}

/// One capture group of a match, in the order the pattern numbers them.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PatternGroup {
    pub name: Option<String>,
    /// What the group matched, or none where it took no part.
    pub value: Option<String>,
}

/// A match with what each of its pattern's groups matched.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PatternCaptures {
    pub pattern_index: usize,
    pub value: String,
    pub groups: Vec<PatternGroup>,
}

/// Patterns compiled together, held to a memory limit.
#[derive(Debug)]
pub(crate) struct Matcher {
    engine: PatternEngine,
    pattern_count: usize,
}

#[derive(Debug)]
enum PatternEngine {
    Regex(RegexEngine),
    Literal(AhoCorasick),
}

#[derive(Debug)]
struct RegexEngine {
    regex: Regex,
    prefilter: Option<AhoCorasick>,
}

impl Matcher {
    /// Compiles patterns.
    ///
    /// `match_all` makes [`Matcher::matching_patterns`] report every pattern that matches. Without
    /// it, the earliest match wins.
    ///
    /// # Errors
    ///
    /// Returns an error when there are no patterns, one is invalid or not supported, or the
    /// result needs more than `max_memory` bytes.
    pub fn new(
        patterns: &[String],
        options: MatchOptions,
        match_all: bool,
        max_memory: usize,
    ) -> Result<Self> {
        let engine = build_pattern_engine(patterns, options, match_all)?;
        let matcher = Self {
            engine,
            pattern_count: patterns.len(),
        };
        let memory = matcher.memory_usage();

        if memory > max_memory {
            return Err(PatternError(format!(
                "Compiled matcher requires {memory} bytes, exceeding the {max_memory} byte limit."
            )));
        }

        Ok(matcher)
    }

    pub fn is_match(&self, input: &str) -> bool {
        match &self.engine {
            PatternEngine::Regex(engine) => engine.is_match(input),
            PatternEngine::Literal(matcher) => matcher.is_match(input),
        }
    }

    pub fn find(&self, input: &str) -> Option<PatternMatch> {
        let (pattern_index, start, end) = match &self.engine {
            PatternEngine::Regex(engine) => {
                let matched = engine.find(input)?;
                (matched.pattern().as_usize(), matched.start(), matched.end())
            }
            PatternEngine::Literal(matcher) => {
                let matched = matcher.find(input)?;
                (matched.pattern().as_usize(), matched.start(), matched.end())
            }
        };

        Some(PatternMatch {
            pattern_index,
            start,
            end,
            value: input[start..end].to_owned(),
        })
    }

    /// Finds one match and what its groups matched. A pattern compiled to plain text has no
    /// groups.
    pub fn captures(&self, input: &str) -> Option<PatternCaptures> {
        match &self.engine {
            PatternEngine::Regex(engine) => engine.captures(input),
            PatternEngine::Literal(_) => self.find(input).map(|found| PatternCaptures {
                pattern_index: found.pattern_index,
                value: found.value,
                groups: Vec::new(),
            }),
        }
    }

    /// Finds every pattern that matches anywhere in the input, in order. The matcher must have
    /// been compiled with `match_all`.
    pub fn matching_patterns(&self, input: &str) -> Vec<usize> {
        match &self.engine {
            PatternEngine::Regex(engine) => {
                let mut matches = MatchedPatterns::new(self.pattern_count);

                engine.which_overlapping_matches(input, &mut matches);

                matches.iter().map(|pattern| pattern.as_usize()).collect()
            }
            PatternEngine::Literal(matcher) => {
                let mut matches = vec![false; self.pattern_count];
                let mut remaining = self.pattern_count;

                for matched in matcher.find_overlapping_iter(input) {
                    let index = matched.pattern().as_usize();
                    if matches[index] {
                        continue;
                    }

                    matches[index] = true;
                    remaining -= 1;

                    if remaining == 0 {
                        break;
                    }
                }

                matches
                    .iter()
                    .enumerate()
                    .filter_map(|(index, matched)| matched.then_some(index))
                    .collect()
            }
        }
    }

    pub fn memory_usage(&self) -> usize {
        match &self.engine {
            PatternEngine::Regex(engine) => engine.memory_usage(),
            PatternEngine::Literal(matcher) => matcher.memory_usage(),
        }
    }
}

impl RegexEngine {
    fn is_match(&self, input: &str) -> bool {
        self.prefilter
            .as_ref()
            .is_none_or(|prefilter| prefilter.is_match(input))
            && self.regex.is_match(input)
    }

    fn find(&self, input: &str) -> Option<regex_automata::Match> {
        if self
            .prefilter
            .as_ref()
            .is_some_and(|prefilter| !prefilter.is_match(input))
        {
            return None;
        }

        self.regex.find(input)
    }

    fn captures(&self, input: &str) -> Option<PatternCaptures> {
        if self
            .prefilter
            .as_ref()
            .is_some_and(|prefilter| !prefilter.is_match(input))
        {
            return None;
        }

        let mut captures = self.regex.create_captures();
        self.regex.captures(input, &mut captures);

        let matched = captures.get_match()?;
        let pattern = matched.pattern();
        let groups = (1..captures.group_len())
            .map(|index| PatternGroup {
                name: captures
                    .group_info()
                    .to_name(pattern, index)
                    .map(str::to_owned),
                value: captures
                    .get_group(index)
                    .map(|span| input[span.start..span.end].to_owned()),
            })
            .collect();

        Some(PatternCaptures {
            pattern_index: pattern.as_usize(),
            value: input[matched.start()..matched.end()].to_owned(),
            groups,
        })
    }

    fn which_overlapping_matches(&self, input: &str, matches: &mut MatchedPatterns) {
        if self
            .prefilter
            .as_ref()
            .is_some_and(|prefilter| !prefilter.is_match(input))
        {
            return;
        }

        self.regex
            .which_overlapping_matches(&Input::new(input), matches);
    }

    fn memory_usage(&self) -> usize {
        self.regex.memory_usage() + self.prefilter.as_ref().map_or(0, AhoCorasick::memory_usage)
    }
}

/// Plain words and phrases, matched as written.
#[derive(Debug)]
pub struct WordMatcher(AhoCorasick);

impl WordMatcher {
    /// Compiles words.
    ///
    /// # Errors
    ///
    /// Returns an error when there are no words, or too many to compile.
    pub fn new(words: &[String]) -> Result<Self> {
        if words.is_empty() {
            return Err(PatternError(
                "At least one literal pattern is required.".to_owned(),
            ));
        }

        build_literal_matcher(words, false).map(Self)
    }

    /// Finds the first word in the input, even inside another word.
    pub fn find(&self, input: &str) -> Option<PatternMatch> {
        self.0.find(input).map(|found| describe(input, found))
    }

    /// Finds the earliest configured word that stands on its own in the input.
    pub fn find_whole_word(&self, input: &str) -> Option<PatternMatch> {
        let mut selected: Option<aho_corasick::Match> = None;

        for matched in self.0.find_overlapping_iter(input) {
            if !is_word_boundary(input, matched.start(), matched.end()) {
                continue;
            }

            if selected
                .as_ref()
                .is_none_or(|current| matched.pattern() < current.pattern())
            {
                selected = Some(matched);
                if matched.pattern().as_usize() == 0 {
                    break;
                }
            }
        }

        selected.map(|found| describe(input, found))
    }
}

fn describe(input: &str, found: aho_corasick::Match) -> PatternMatch {
    PatternMatch {
        pattern_index: found.pattern().as_usize(),
        start: found.start(),
        end: found.end(),
        value: input[found.start()..found.end()].to_owned(),
    }
}

fn is_word_boundary(input: &str, start: usize, end: usize) -> bool {
    let before = input[..start].chars().next_back();
    let after = input[end..].chars().next();

    !before.is_some_and(is_word_character) && !after.is_some_and(is_word_character)
}

fn is_word_character(character: char) -> bool {
    character.is_alphanumeric() || character == '_'
}

fn build_pattern_engine(
    patterns: &[String],
    options: MatchOptions,
    match_all: bool,
) -> Result<PatternEngine> {
    if patterns.is_empty() {
        return Err(PatternError(
            "At least one regular expression is required.".to_owned(),
        ));
    }

    if let Some(literals) = parse_literals(patterns)
        && (!options.case_insensitive || literals.iter().all(|literal| literal.is_ascii()))
    {
        return build_literal_matcher(&literals, options.case_insensitive)
            .map(PatternEngine::Literal);
    }

    build_regex(patterns, options, match_all).map(PatternEngine::Regex)
}

fn parse_literals(patterns: &[String]) -> Option<Vec<String>> {
    patterns
        .iter()
        .map(|pattern| {
            let expression = ParserBuilder::new()
                .utf8(true)
                .unicode(true)
                .build()
                .parse(pattern)
                .ok()?;
            let HirKind::Literal(literal) = expression.kind() else {
                return None;
            };

            String::from_utf8(literal.0.to_vec()).ok()
        })
        .collect()
}

fn build_literal_matcher(patterns: &[String], ascii_case_insensitive: bool) -> Result<AhoCorasick> {
    AhoCorasickBuilder::new()
        .match_kind(AhoCorasickMatchKind::Standard)
        .ascii_case_insensitive(ascii_case_insensitive)
        .build(patterns)
        .map_err(|error| PatternError(error.to_string()))
}

fn build_regex(patterns: &[String], options: MatchOptions, match_all: bool) -> Result<RegexEngine> {
    let mut builder = Regex::builder();

    builder
        .configure(
            Regex::config()
                .match_kind(if match_all {
                    MatchKind::All
                } else {
                    MatchKind::LeftmostFirst
                })
                .nfa_size_limit(Some(NFA_SIZE_LIMIT))
                .onepass_size_limit(Some(ONE_PASS_SIZE_LIMIT))
                .dfa_size_limit(Some(DFA_SIZE_LIMIT))
                .hybrid_cache_capacity(HYBRID_CACHE_CAPACITY),
        )
        .syntax(
            syntax::Config::new()
                .case_insensitive(options.case_insensitive)
                .dot_matches_new_line(options.dot_all)
                .multi_line(options.multi_line)
                .unicode(true)
                .utf8(true),
        );

    let regex = builder
        .build_many(patterns)
        .map_err(|error| PatternError(error.to_string()))?;
    let prefilter = build_regex_prefilter(patterns, options);

    Ok(RegexEngine { regex, prefilter })
}

fn build_regex_prefilter(patterns: &[String], options: MatchOptions) -> Option<AhoCorasick> {
    let mut literals = Vec::new();
    let mut unique = HashSet::new();

    for pattern in patterns {
        let hir = parse_hir(pattern, options)?;
        let sequence = select_literal_sequence(&hir)?;

        for literal in sequence.literals()? {
            if literal.is_empty() || literal.len() < 2 {
                return None;
            }

            let bytes = literal.as_bytes().to_vec();
            if unique.insert(bytes.clone()) {
                literals.push(bytes);
            }
        }
    }

    if literals.is_empty() {
        return None;
    }

    AhoCorasickBuilder::new()
        .match_kind(AhoCorasickMatchKind::Standard)
        .build(literals)
        .ok()
}

fn parse_hir(pattern: &str, options: MatchOptions) -> Option<Hir> {
    ParserBuilder::new()
        .case_insensitive(options.case_insensitive)
        .dot_matches_new_line(options.dot_all)
        .multi_line(options.multi_line)
        .unicode(true)
        .utf8(true)
        .build()
        .parse(pattern)
        .ok()
}

fn select_literal_sequence(hir: &Hir) -> Option<Seq> {
    let prefix = Extractor::new()
        .limit_class(8)
        .limit_repeat(16)
        .limit_literal_len(64)
        .limit_total(32)
        .extract(hir);

    let suffix = Extractor::new()
        .kind(ExtractKind::Suffix)
        .limit_class(8)
        .limit_repeat(16)
        .limit_literal_len(64)
        .limit_total(32)
        .extract(hir);

    match (
        literal_sequence_score(&prefix),
        literal_sequence_score(&suffix),
    ) {
        (None, None) => None,
        (Some(_), None) => Some(prefix),
        (None, Some(_)) => Some(suffix),
        (Some(prefix_score), Some(suffix_score)) => Some(if suffix_score > prefix_score {
            suffix
        } else {
            prefix
        }),
    }
}

fn literal_sequence_score(sequence: &Seq) -> Option<usize> {
    let literals = sequence.literals()?;
    if literals.is_empty() {
        return None;
    }

    let mut score = usize::MAX;

    for literal in literals {
        score = score.min(literal_score(literal)?);
    }

    Some(score)
}

fn literal_score(literal: &regex_syntax::hir::literal::Literal) -> Option<usize> {
    if literal.len() < 2 {
        return None;
    }

    let mut seen = [false; 256];
    let mut score = literal.len().min(4);

    for byte in literal.as_bytes() {
        let index = *byte as usize;
        if seen[index] {
            continue;
        }

        seen[index] = true;
        score += match byte.to_ascii_lowercase() {
            b' ' | b'a' | b'e' | b'h' | b'i' | b'l' | b'n' | b'o' | b'r' | b's' | b't' => 1,
            b'b'..=b'z' => 3,
            b'0'..=b'9' => 4,
            0x00..=0x7F => 5,
            _ => 6,
        };
    }

    Some(score)
}

// Patterns written by server owners, held to Repaint's memory limits.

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
    pub fn new(source: &str, options: MatchOptions) -> Result<Self> {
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
    pub fn any(patterns: &[String], options: MatchOptions) -> Result<Self> {
        Self::compile(patterns, options, false)
    }

    /// Compiles patterns to find every one that matches.
    ///
    /// # Errors
    ///
    /// The same as [`PatternSet::any`].
    pub fn all(patterns: &[String], options: MatchOptions) -> Result<Self> {
        Self::compile(patterns, options, true)
    }

    fn compile(patterns: &[String], options: MatchOptions, match_all: bool) -> Result<Self> {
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
) -> Result<()> {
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

    const CASE_INSENSITIVE: MatchOptions = MatchOptions {
        case_insensitive: true,
        dot_all: false,
        multi_line: false,
    };

    fn matcher(patterns: &[&str], options: MatchOptions, match_all: bool) -> Matcher {
        let patterns: Vec<String> = patterns.iter().map(|&pattern| pattern.into()).collect();

        Matcher::new(&patterns, options, match_all, usize::MAX).unwrap()
    }

    #[test]
    fn reports_every_matching_pattern() {
        let matcher = matcher(&["alpha", "beta", "gamma"], MatchOptions::default(), true);

        assert_eq!(matcher.matching_patterns("beta alpha"), [0, 1]);
    }

    #[test]
    fn reports_every_matching_regular_expression() {
        let matcher = matcher(&["a+", "b+", "c+"], MatchOptions::default(), true);

        assert_eq!(matcher.matching_patterns("bb aa"), [0, 1]);
    }

    #[test]
    fn applies_unicode_case_insensitive_matching() {
        let matcher = matcher(&["é"], CASE_INSENSITIVE, false);

        assert!(matches!(matcher.engine, PatternEngine::Regex(_)));
        assert!(matcher.is_match("É"));
    }

    #[test]
    fn accelerates_ascii_case_insensitive_literals() {
        let matcher = matcher(&["repaint"], CASE_INSENSITIVE, false);

        assert!(matches!(matcher.engine, PatternEngine::Literal(_)));
        assert!(matcher.is_match("REPAINT"));
    }

    #[test]
    fn accelerates_literal_expressions() {
        let matcher = matcher(&[r"hello\.world"], MatchOptions::default(), false);

        assert!(matches!(matcher.engine, PatternEngine::Literal(_)));
        assert!(matcher.is_match("hello.world"));
        assert!(!matcher.is_match("hello-world"));
    }

    #[test]
    fn retains_regex_semantics() {
        let matcher = matcher(&["hello.+world"], MatchOptions::default(), false);

        assert!(matches!(matcher.engine, PatternEngine::Regex(_)));
        assert!(matcher.is_match("hello, world"));
    }

    #[test]
    fn preserves_matches_with_required_literal_prefilters() {
        let matcher = matcher(
            &[r"(?:alpha|beta)-\d+-omega", r"prefix(?:one|two)suffix"],
            CASE_INSENSITIVE,
            true,
        );

        let PatternEngine::Regex(engine) = &matcher.engine else {
            panic!("expected the expressions to use the regex engine");
        };

        assert!(engine.prefilter.is_some());
        assert!(matcher.is_match("BETA-42-OMEGA"));
        assert!(matcher.is_match("PREFIXTWOSUFFIX"));
        assert!(!matcher.is_match("an unrelated message"));
        assert_eq!(
            matcher.matching_patterns("beta-42-omega prefixtwosuffix"),
            [0, 1]
        );
    }

    #[test]
    fn skips_prefilters_when_a_pattern_has_no_required_literal() {
        let matcher = matcher(&[r"(?:foo)?\d+", "bar+"], MatchOptions::default(), false);

        let PatternEngine::Regex(engine) = &matcher.engine else {
            panic!("expected the expressions to use the regex engine");
        };

        assert!(engine.prefilter.is_none());
        assert!(matcher.is_match("123"));
    }

    #[test]
    fn rejects_matchers_above_the_memory_limit() {
        let result = Matcher::new(&["a{400}z".into()], MatchOptions::default(), false, 1);

        assert!(result.is_err());
    }

    #[test]
    fn finds_unicode_whole_words() {
        let matcher = WordMatcher::new(&["cat".into(), "é".into()]).unwrap();
        let matched = matcher.find_whole_word("catapult café é").unwrap();

        assert_eq!(matched.pattern_index, 1);
        assert_eq!(matched.value, "é");
    }

    #[test]
    fn captures_named_and_numbered_groups() {
        let matcher = matcher(
            &[r"(?P<main>\d+) is (\d+)( too)?"],
            MatchOptions::default(),
            false,
        );
        let found = matcher.captures("say 12 is 34 now").unwrap();

        assert_eq!(found.value, "12 is 34");
        assert_eq!(found.groups.len(), 3);
        assert_eq!(found.groups[0].name.as_deref(), Some("main"));
        assert_eq!(found.groups[0].value.as_deref(), Some("12"));
        assert_eq!(found.groups[1].name, None);
        assert_eq!(found.groups[1].value.as_deref(), Some("34"));
        assert_eq!(found.groups[2].value, None);
        assert!(matcher.captures("nothing here").is_none());
    }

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
