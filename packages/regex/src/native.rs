use aho_corasick::{AhoCorasick, AhoCorasickBuilder, MatchKind as AhoCorasickMatchKind};
use napi::{Error, Result, Status, bindgen_prelude::Uint32Array};
use napi_derive::napi;
use regex_automata::{Input, MatchKind, PatternSet, meta::Regex, util::syntax};
use regex_syntax::{
    ParserBuilder,
    hir::{
        Hir, HirKind,
        literal::{ExtractKind, Extractor, Seq},
    },
};
use std::collections::HashSet;

use crate::disguises::{self, Disguises};

const NFA_SIZE_LIMIT: usize = 8 * 1024 * 1024;
const ONE_PASS_SIZE_LIMIT: usize = 1024 * 1024;
const DFA_SIZE_LIMIT: usize = 2 * 1024 * 1024;
const HYBRID_CACHE_CAPACITY: usize = 512 * 1024;

/// Which disguises to see through, each on its own.
#[napi(object)]
pub struct DisguiseOptions {
    pub confusables: bool,
    pub hidden_characters: bool,
    pub leetspeak: bool,
    pub spaced_letters: bool,
}

impl From<DisguiseOptions> for Disguises {
    fn from(options: DisguiseOptions) -> Self {
        Self {
            confusables: options.confusables,
            hidden_characters: options.hidden_characters,
            leetspeak: options.leetspeak,
            spaced_letters: options.spaced_letters,
        }
    }
}

#[napi(object)]
pub struct DisguiseReading {
    pub text: String,
    pub whole_words_only: bool,
}

#[napi]
pub fn disguise_readings(
    content: String,
    case_sensitive: bool,
    options: DisguiseOptions,
) -> Vec<DisguiseReading> {
    disguises::readings(&content, case_sensitive, options.into())
        .into_iter()
        .map(|reading| DisguiseReading {
            text: reading.text,
            whole_words_only: reading.whole_words_only,
        })
        .collect()
}

#[napi]
pub fn read_disguised_entry(
    entry: String,
    case_sensitive: bool,
    options: DisguiseOptions,
) -> String {
    disguises::read_entry(&entry, case_sensitive, options.into())
}

#[napi(object)]
#[derive(Default)]
pub struct PatternMatcherOptions {
    pub case_insensitive: Option<bool>,
    pub dot_all: Option<bool>,
    pub multi_line: Option<bool>,
    pub match_all: Option<bool>,
    pub max_memory: Option<u32>,
}

#[napi(object)]
pub struct PatternMatch {
    pub pattern_index: u32,
    pub start: u32,
    pub end: u32,
    pub value: String,
}

/// One capture group of a match, in the order the pattern numbers them.
#[napi(object)]
pub struct PatternGroup {
    pub name: Option<String>,
    /// What the group matched, or none where it took no part.
    pub value: Option<String>,
}

/// A match with what each of its pattern's groups matched.
#[napi(object)]
pub struct PatternCaptures {
    pub pattern_index: u32,
    pub value: String,
    pub groups: Vec<PatternGroup>,
}

#[napi]
pub struct PatternMatcher {
    engine: PatternEngine,
    pattern_count: usize,
    matches_all: bool,
    matches: PatternSet,
}

enum PatternEngine {
    Regex(RegexEngine),
    Literal(AhoCorasick),
}

struct RegexEngine {
    regex: Regex,
    prefilter: Option<AhoCorasick>,
}

#[napi]
impl PatternMatcher {
    #[napi(constructor)]
    pub fn new(patterns: Vec<String>, options: Option<PatternMatcherOptions>) -> Result<Self> {
        let pattern_count = patterns.len();
        let matches_all = options
            .as_ref()
            .and_then(|options| options.match_all)
            .unwrap_or(false);
        let engine = build_checked_pattern_engine(&patterns, options)?;

        Ok(Self {
            engine,
            pattern_count,
            matches_all,
            matches: PatternSet::new(pattern_count),
        })
    }

    #[napi]
    pub fn is_match(&self, input: String) -> bool {
        match &self.engine {
            PatternEngine::Regex(engine) => engine.is_match(&input),
            PatternEngine::Literal(matcher) => matcher.is_match(&input),
        }
    }

    #[napi]
    pub fn find(&self, input: String) -> Option<PatternMatch> {
        match &self.engine {
            PatternEngine::Regex(engine) => {
                let matched = engine.find(&input)?;
                let start = matched.start();
                let end = matched.end();

                Some(PatternMatch {
                    pattern_index: matched.pattern().as_u32(),
                    start: start as u32,
                    end: end as u32,
                    value: input[start..end].to_owned(),
                })
            }
            PatternEngine::Literal(matcher) => {
                let matched = matcher.find(&input)?;

                Some(PatternMatch {
                    pattern_index: matched.pattern().as_u32(),
                    start: matched.start() as u32,
                    end: matched.end() as u32,
                    value: input[matched.start()..matched.end()].to_owned(),
                })
            }
        }
    }

    /// Finds one match and what its groups matched. A pattern compiled to plain literals has no
    /// groups.
    #[napi]
    pub fn captures(&self, input: String) -> Option<PatternCaptures> {
        match &self.engine {
            PatternEngine::Regex(engine) => engine.captures(&input),
            PatternEngine::Literal(matcher) => {
                let matched = matcher.find(&input)?;

                Some(PatternCaptures {
                    pattern_index: matched.pattern().as_u32(),
                    value: input[matched.start()..matched.end()].to_owned(),
                    groups: Vec::new(),
                })
            }
        }
    }

    #[napi]
    pub fn matching_pattern_indices(&self, input: String) -> Result<Vec<u32>> {
        if !self.matches_all {
            return Err(Error::new(
                Status::InvalidArg,
                "The matcher was not compiled to report all matches.",
            ));
        }

        Ok(match &self.engine {
            PatternEngine::Regex(engine) => {
                let mut matches = PatternSet::new(self.pattern_count);

                engine.which_overlapping_matches(&input, &mut matches);

                matches.iter().map(|pattern| pattern.as_u32()).collect()
            }
            PatternEngine::Literal(matcher) => {
                let mut matches = vec![false; self.pattern_count];
                let mut remaining = self.pattern_count;

                for matched in matcher.find_overlapping_iter(&input) {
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
                    .filter_map(|(index, matched)| matched.then_some(index as u32))
                    .collect()
            }
        })
    }

    #[napi]
    pub fn fill_matching_pattern_bits(
        &mut self,
        input: String,
        mut output: Uint32Array,
    ) -> Result<bool> {
        if !self.matches_all {
            return Err(Error::new(
                Status::InvalidArg,
                "The matcher was not compiled to report all matches.",
            ));
        }

        let output = unsafe { output.as_mut() };
        prepare_pattern_bits(output, self.pattern_count)?;

        let matched = match &self.engine {
            PatternEngine::Regex(engine) => {
                self.matches.clear();
                engine.which_overlapping_matches(&input, &mut self.matches);

                for pattern in self.matches.iter() {
                    set_pattern_bit(output, pattern.as_usize());
                }

                !self.matches.is_empty()
            }
            PatternEngine::Literal(matcher) => {
                fill_literal_pattern_bits(matcher, &input, output, self.pattern_count, false)
            }
        };

        Ok(matched)
    }

    #[napi(getter)]
    pub fn pattern_count(&self) -> u32 {
        self.pattern_count as u32
    }

    #[napi(getter)]
    pub fn memory_usage(&self) -> f64 {
        let match_memory = if self.matches_all {
            self.pattern_count.div_ceil(8)
        } else {
            0
        };

        (pattern_engine_memory(&self.engine) + match_memory) as f64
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
            pattern_index: pattern.as_u32(),
            value: input[matched.start()..matched.end()].to_owned(),
            groups,
        })
    }

    fn which_overlapping_matches(&self, input: &str, matches: &mut PatternSet) {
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

#[napi]
pub fn validate_pattern(pattern: String, options: Option<PatternMatcherOptions>) -> Result<f64> {
    let engine = build_checked_pattern_engine(&[pattern], options)?;

    Ok(pattern_engine_memory(&engine) as f64)
}

/// Applies automod's expanded-program policy without changing general-purpose highlights regexes.
#[napi]
pub fn validate_automod_pattern(pattern: String, case_insensitive: bool) -> Result<f64> {
    crate::automod::validate_pattern(&pattern, case_insensitive)
        .map(|memory| memory as f64)
        .map_err(|error| Error::new(Status::InvalidArg, error))
}

#[napi]
pub struct LiteralMatcher {
    matcher: AhoCorasick,
    pattern_count: usize,
}

#[napi]
impl LiteralMatcher {
    #[napi(constructor)]
    pub fn new(patterns: Vec<String>) -> Result<Self> {
        if patterns.is_empty() {
            return Err(Error::new(
                Status::InvalidArg,
                "At least one literal pattern is required.",
            ));
        }

        let pattern_count = patterns.len();
        let matcher = build_literal_matcher(patterns, false)?;

        Ok(Self {
            matcher,
            pattern_count,
        })
    }

    #[napi]
    pub fn find(&self, input: String) -> Option<PatternMatch> {
        let matched = self.matcher.find(&input)?;

        Some(PatternMatch {
            pattern_index: matched.pattern().as_u32(),
            start: matched.start() as u32,
            end: matched.end() as u32,
            value: input[matched.start()..matched.end()].to_owned(),
        })
    }

    #[napi]
    pub fn find_whole_word(&self, input: String) -> Option<PatternMatch> {
        let mut selected = None;

        for matched in self.matcher.find_overlapping_iter(&input) {
            if !is_word_boundary(&input, matched.start(), matched.end()) {
                continue;
            }

            if selected
                .as_ref()
                .is_none_or(|current: &aho_corasick::Match| {
                    matched.pattern().as_usize() < current.pattern().as_usize()
                })
            {
                selected = Some(matched);
                if matched.pattern().as_usize() == 0 {
                    break;
                }
            }
        }

        let matched = selected?;

        Some(PatternMatch {
            pattern_index: matched.pattern().as_u32(),
            start: matched.start() as u32,
            end: matched.end() as u32,
            value: input[matched.start()..matched.end()].to_owned(),
        })
    }

    #[napi]
    pub fn fill_matching_pattern_bits(
        &self,
        input: String,
        mut output: Uint32Array,
    ) -> Result<bool> {
        let output = unsafe { output.as_mut() };
        prepare_pattern_bits(output, self.pattern_count)?;
        let matched =
            fill_literal_pattern_bits(&self.matcher, &input, output, self.pattern_count, false);

        Ok(matched)
    }

    #[napi]
    pub fn fill_matching_whole_word_pattern_bits(
        &self,
        input: String,
        mut output: Uint32Array,
    ) -> Result<bool> {
        let output = unsafe { output.as_mut() };
        prepare_pattern_bits(output, self.pattern_count)?;
        let matched =
            fill_literal_pattern_bits(&self.matcher, &input, output, self.pattern_count, true);

        Ok(matched)
    }

    #[napi(getter)]
    pub fn pattern_count(&self) -> u32 {
        self.pattern_count as u32
    }

    #[napi(getter)]
    pub fn memory_usage(&self) -> f64 {
        self.matcher.memory_usage() as f64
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

fn prepare_pattern_bits(output: &mut [u32], pattern_count: usize) -> Result<()> {
    let required = pattern_count.div_ceil(u32::BITS as usize);

    if output.len() < required {
        return Err(Error::new(
            Status::InvalidArg,
            format!("The output bitset requires at least {required} words."),
        ));
    }

    output.fill(0);
    Ok(())
}

fn set_pattern_bit(output: &mut [u32], pattern_index: usize) {
    output[pattern_index / u32::BITS as usize] |= 1 << (pattern_index % u32::BITS as usize);
}

fn fill_literal_pattern_bits(
    matcher: &AhoCorasick,
    input: &str,
    output: &mut [u32],
    pattern_count: usize,
    whole_word: bool,
) -> bool {
    let mut remaining = pattern_count;
    let mut matched_any = false;

    for matched in matcher.find_overlapping_iter(input) {
        if whole_word && !is_word_boundary(input, matched.start(), matched.end()) {
            continue;
        }

        let pattern_index = matched.pattern().as_usize();
        let word = pattern_index / u32::BITS as usize;
        let mask = 1 << (pattern_index % u32::BITS as usize);
        if output[word] & mask != 0 {
            continue;
        }

        output[word] |= mask;
        matched_any = true;
        remaining -= 1;
        if remaining == 0 {
            break;
        }
    }

    matched_any
}

fn pattern_engine_memory(engine: &PatternEngine) -> usize {
    match engine {
        PatternEngine::Regex(engine) => engine.memory_usage(),
        PatternEngine::Literal(matcher) => matcher.memory_usage(),
    }
}

fn build_checked_pattern_engine(
    patterns: &[String],
    options: Option<PatternMatcherOptions>,
) -> Result<PatternEngine> {
    let max_memory = options.as_ref().and_then(|options| options.max_memory);
    let engine = build_pattern_engine(patterns, options)?;
    let memory = pattern_engine_memory(&engine);

    if max_memory.is_some_and(|limit| memory > limit as usize) {
        return Err(Error::new(
            Status::GenericFailure,
            format!(
                "Compiled matcher requires {memory} bytes, exceeding the {} byte limit.",
                max_memory.unwrap_or_default()
            ),
        ));
    }

    Ok(engine)
}

fn build_pattern_engine(
    patterns: &[String],
    options: Option<PatternMatcherOptions>,
) -> Result<PatternEngine> {
    if patterns.is_empty() {
        return Err(Error::new(
            Status::InvalidArg,
            "At least one regular expression is required.",
        ));
    }

    let options = options.unwrap_or_default();

    if let Some(literals) = parse_literals(patterns) {
        let case_insensitive = options.case_insensitive.unwrap_or(false);

        if !case_insensitive || literals.iter().all(|literal| literal.is_ascii()) {
            return build_literal_matcher(literals, case_insensitive).map(PatternEngine::Literal);
        }
    }

    build_regex(patterns, &options).map(PatternEngine::Regex)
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

fn build_literal_matcher(
    patterns: Vec<String>,
    ascii_case_insensitive: bool,
) -> Result<AhoCorasick> {
    AhoCorasickBuilder::new()
        .match_kind(AhoCorasickMatchKind::Standard)
        .ascii_case_insensitive(ascii_case_insensitive)
        .build(patterns)
        .map_err(|error| Error::new(Status::InvalidArg, error.to_string()))
}

fn build_regex(patterns: &[String], options: &PatternMatcherOptions) -> Result<RegexEngine> {
    let mut builder = Regex::builder();

    builder
        .configure(
            Regex::config()
                .match_kind(if options.match_all.unwrap_or(false) {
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
                .case_insensitive(options.case_insensitive.unwrap_or(false))
                .dot_matches_new_line(options.dot_all.unwrap_or(false))
                .multi_line(options.multi_line.unwrap_or(false))
                .unicode(true)
                .utf8(true),
        );

    let regex = builder
        .build_many(patterns)
        .map_err(|error| Error::new(Status::InvalidArg, error.to_string()))?;
    let prefilter = build_regex_prefilter(patterns, options);

    Ok(RegexEngine { regex, prefilter })
}

fn build_regex_prefilter(
    patterns: &[String],
    options: &PatternMatcherOptions,
) -> Option<AhoCorasick> {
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

fn parse_hir(pattern: &str, options: &PatternMatcherOptions) -> Option<Hir> {
    ParserBuilder::new()
        .case_insensitive(options.case_insensitive.unwrap_or(false))
        .dot_matches_new_line(options.dot_all.unwrap_or(false))
        .multi_line(options.multi_line.unwrap_or(false))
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reports_every_matching_pattern() {
        let matcher = PatternMatcher::new(
            vec!["alpha".into(), "beta".into(), "gamma".into()],
            Some(PatternMatcherOptions {
                case_insensitive: None,
                dot_all: None,
                multi_line: None,
                match_all: Some(true),
                max_memory: None,
            }),
        )
        .unwrap();

        assert_eq!(
            matcher
                .matching_pattern_indices("beta alpha".into())
                .unwrap(),
            vec![0, 1]
        );
    }

    #[test]
    fn reports_every_matching_regular_expression() {
        let matcher = PatternMatcher::new(
            vec!["a+".into(), "b+".into(), "c+".into()],
            Some(PatternMatcherOptions {
                match_all: Some(true),
                ..Default::default()
            }),
        )
        .unwrap();

        assert_eq!(
            matcher.matching_pattern_indices("bb aa".into()).unwrap(),
            vec![0, 1]
        );
    }

    #[test]
    fn applies_unicode_case_insensitive_matching() {
        let matcher = PatternMatcher::new(
            vec!["é".into()],
            Some(PatternMatcherOptions {
                case_insensitive: Some(true),
                dot_all: None,
                multi_line: None,
                match_all: None,
                max_memory: None,
            }),
        )
        .unwrap();

        assert!(matches!(matcher.engine, PatternEngine::Regex(_)));
        assert!(matcher.is_match("É".into()));
    }

    #[test]
    fn accelerates_ascii_case_insensitive_literals() {
        let matcher = PatternMatcher::new(
            vec!["repaint".into()],
            Some(PatternMatcherOptions {
                case_insensitive: Some(true),
                dot_all: None,
                multi_line: None,
                match_all: None,
                max_memory: None,
            }),
        )
        .unwrap();

        assert!(matches!(matcher.engine, PatternEngine::Literal(_)));
        assert!(matcher.is_match("REPAINT".into()));
    }

    #[test]
    fn accelerates_literal_expressions() {
        let matcher = PatternMatcher::new(vec![r"hello\.world".into()], None).unwrap();

        assert!(matches!(matcher.engine, PatternEngine::Literal(_)));
        assert!(matcher.is_match("hello.world".into()));
        assert!(!matcher.is_match("hello-world".into()));
    }

    #[test]
    fn retains_regex_semantics() {
        let matcher = PatternMatcher::new(vec![r"hello.+world".into()], None).unwrap();

        assert!(matches!(matcher.engine, PatternEngine::Regex(_)));
        assert!(matcher.is_match("hello, world".into()));
    }

    #[test]
    fn preserves_matches_with_required_literal_prefilters() {
        let matcher = PatternMatcher::new(
            vec![
                r"(?:alpha|beta)-\d+-omega".into(),
                r"prefix(?:one|two)suffix".into(),
            ],
            Some(PatternMatcherOptions {
                case_insensitive: Some(true),
                match_all: Some(true),
                ..Default::default()
            }),
        )
        .unwrap();

        let PatternEngine::Regex(engine) = &matcher.engine else {
            panic!("expected the expressions to use the regex engine");
        };

        assert!(engine.prefilter.is_some());
        assert!(matcher.is_match("BETA-42-OMEGA".into()));
        assert!(matcher.is_match("PREFIXTWOSUFFIX".into()));
        assert!(!matcher.is_match("an unrelated message".into()));
        assert_eq!(
            matcher
                .matching_pattern_indices("beta-42-omega prefixtwosuffix".into())
                .unwrap(),
            vec![0, 1]
        );
    }

    #[test]
    fn skips_prefilters_when_a_pattern_has_no_required_literal() {
        let matcher =
            PatternMatcher::new(vec![r"(?:foo)?\d+".into(), r"bar+".into()], None).unwrap();

        let PatternEngine::Regex(engine) = &matcher.engine else {
            panic!("expected the expressions to use the regex engine");
        };

        assert!(engine.prefilter.is_none());
        assert!(matcher.is_match("123".into()));
    }

    #[test]
    fn rejects_matchers_above_the_memory_limit() {
        let matcher = PatternMatcher::new(
            vec![r"a{400}z".into()],
            Some(PatternMatcherOptions {
                max_memory: Some(1),
                ..Default::default()
            }),
        );

        assert!(matcher.is_err());
    }

    #[test]
    fn finds_unicode_whole_words() {
        let matcher = LiteralMatcher::new(vec!["cat".into(), "é".into()]).unwrap();
        let matched = matcher.find_whole_word("catapult café é".into()).unwrap();

        assert_eq!(matched.pattern_index, 1);
        assert_eq!(matched.value, "é");
    }

    #[test]
    fn captures_named_and_numbered_groups() {
        let matcher =
            PatternMatcher::new(vec![r"(?P<main>\d+) is (\d+)( too)?".into()], None).unwrap();
        let found = matcher.captures("say 12 is 34 now".into()).unwrap();

        assert_eq!(found.value, "12 is 34");
        assert_eq!(found.groups.len(), 3);
        assert_eq!(found.groups[0].name.as_deref(), Some("main"));
        assert_eq!(found.groups[0].value.as_deref(), Some("12"));
        assert_eq!(found.groups[1].name, None);
        assert_eq!(found.groups[1].value.as_deref(), Some("34"));
        assert_eq!(found.groups[2].value, None);
        assert!(matcher.captures("nothing here".into()).is_none());
    }
}
