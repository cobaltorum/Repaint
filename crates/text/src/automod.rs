//! Automod-only admission checks and interruptible set matching.
//!
//! Deterministic programs scan each byte once. Expressions needing Unicode assertions or a
//! program too large to determinize use a capture-free Thompson simulation with explicit fuel.
//! No search delegates to the meta engine's uninterruptible fallback.

use std::collections::HashSet;

use aho_corasick::{AhoCorasick, AhoCorasickBuilder, MatchKind as AhoCorasickMatchKind};
use regex_automata::{
    Input, MatchKind,
    dfa::{Automaton, dense},
    nfa::thompson::{self, NFA, State, WhichCaptures},
    util::{primitives::StateID, syntax},
};
use regex_syntax::{
    ParserBuilder,
    hir::{
        Hir, HirKind,
        literal::{ExtractKind, Extractor, Seq},
    },
};

/// Maximum expanded HIR cost before Thompson program compilation.
pub const MAXIMUM_PATTERN_COMPLEXITY: usize = 512;
const MAXIMUM_PATTERN_BYTES: usize = 256 * 1024;
const MAXIMUM_GROUP_BYTES: usize = 1024 * 1024;
const MAXIMUM_GROUP_PATTERNS: usize = 40;

/// An inspection could not be completed within its permitted work.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct WorkLimit;

impl std::fmt::Display for WorkLimit {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("The automod inspection exceeded its matching work budget.")
    }
}

impl std::error::Error for WorkLimit {}

/// Shared fuel across every regex and literal group inspected for one message.
pub struct WorkBudget {
    remaining: usize,
}

impl WorkBudget {
    /// Creates a fresh inspection budget. This counts operations, not wall-clock milliseconds.
    pub fn new(remaining: usize) -> Self {
        Self { remaining }
    }

    /// The work still allowed.
    pub fn remaining(&self) -> usize {
        self.remaining
    }

    /// Charges work before it is performed, returning an explicit incomplete result on exhaustion.
    #[inline]
    pub fn spend(&mut self, amount: usize) -> Result<(), WorkLimit> {
        self.remaining = self.remaining.checked_sub(amount).ok_or(WorkLimit)?;
        Ok(())
    }
}

/// Validates the same admission policy used by the automod engine, without retaining a matcher.
pub fn validate_pattern(pattern: &str, case_insensitive: bool) -> Result<usize, String> {
    if pattern.is_empty() || pattern.encode_utf16().count() > 260 {
        return Err("Automod expressions must contain between 1 and 260 characters.".to_owned());
    }

    let hir = ParserBuilder::new()
        .case_insensitive(case_insensitive)
        .build()
        .parse(pattern)
        .map_err(|error| error.to_string())?;
    let cost = complexity(&hir);
    if cost > MAXIMUM_PATTERN_COMPLEXITY {
        return Err(format!(
            "Expanded regex complexity exceeds {MAXIMUM_PATTERN_COMPLEXITY} units. Reduce bounded repetitions or split the expression into simpler patterns."
        ));
    }

    let nfa = compile_nfa(&[pattern], case_insensitive, MAXIMUM_PATTERN_BYTES)?;

    Ok(nfa.memory_usage())
}

fn complexity(hir: &Hir) -> usize {
    match hir.kind() {
        HirKind::Literal(literal) => literal.0.len().max(1),
        HirKind::Capture(capture) => complexity(&capture.sub),
        HirKind::Repetition(repetition) => complexity(&repetition.sub)
            .saturating_mul(
                repetition
                    .max
                    .unwrap_or(repetition.min.saturating_add(1))
                    .max(1) as usize,
            )
            .saturating_add(1),
        HirKind::Concat(parts) | HirKind::Alternation(parts) => parts
            .iter()
            .fold(1usize, |cost, part| cost.saturating_add(complexity(part))),
        _ => 1,
    }
}

fn compile_nfa(
    patterns: &[impl AsRef<str>],
    case_insensitive: bool,
    limit: usize,
) -> Result<NFA, String> {
    NFA::compiler()
        .configure(
            thompson::Config::new()
                .which_captures(WhichCaptures::None)
                .nfa_size_limit(Some(limit)),
        )
        .syntax(syntax::Config::new().case_insensitive(case_insensitive))
        .build_many(patterns)
        .map_err(|error| error.to_string())
}

/// A resident set matcher with reusable scratch space and bounded fallback execution.
pub struct RegexSet {
    nfa: NFA,
    prefilter: Option<AhoCorasick>,
    dfa: Option<dense::DFA<Vec<u32>>>,
    stack: Vec<StateID>,
    next: Vec<StateID>,
    seen: Vec<u32>,
    epoch: u32,
}

impl RegexSet {
    /// Compiles validated expressions, bounding NFA size and deterministic construction memory.
    pub fn new(patterns: &[String], case_insensitive: bool) -> Result<Self, String> {
        if patterns.is_empty() || patterns.len() > MAXIMUM_GROUP_PATTERNS {
            return Err("Automod matcher groups require between 1 and 40 expressions.".to_owned());
        }

        for (index, pattern) in patterns.iter().enumerate() {
            validate_pattern(pattern, case_insensitive)
                .map_err(|error| format!("Regex pattern {}: {error}", index + 1))?;
        }

        let nfa = compile_nfa(patterns, case_insensitive, MAXIMUM_GROUP_BYTES)?;
        let dfa = dense::Builder::new()
            .configure(
                dense::Config::new()
                    .match_kind(MatchKind::All)
                    .unicode_word_boundary(true)
                    .dfa_size_limit(Some(2 * 1024 * 1024))
                    .determinize_size_limit(Some(4 * 1024 * 1024)),
            )
            .build_from_nfa(&nfa)
            .ok();

        let states = nfa.states().len();

        Ok(Self {
            prefilter: build_regex_prefilter(patterns, case_insensitive),
            nfa,
            dfa,
            stack: Vec::with_capacity(states),
            next: Vec::with_capacity(states),
            seen: vec![0; states],
            epoch: 0,
        })
    }

    /// Returns resident program and scratch memory, excluding temporary compiler allocations.
    pub fn memory_usage(&self) -> usize {
        self.prefilter.as_ref().map_or(0, AhoCorasick::memory_usage)
            + self.nfa.memory_usage()
            + self.dfa.as_ref().map_or(0, |dfa| dfa.memory_usage())
            + (self.stack.capacity() + self.next.capacity()) * size_of::<StateID>()
            + self.seen.capacity() * size_of::<u32>()
    }

    /// Clears and populates pattern bits, or reports that matching was incomplete.
    ///
    /// On exhaustion, set bits are conclusive matches; unset bits remain unknown.
    pub fn scan(
        &mut self,
        input: &str,
        bits: &mut [u64],
        budget: &mut WorkBudget,
    ) -> Result<(), WorkLimit> {
        bits.fill(0);

        if let Some(prefilter) = &self.prefilter {
            budget.spend(input.len())?;
            if !prefilter.is_match(input) {
                return Ok(());
            }
        }

        if let Some(dfa) = &self.dfa {
            let mut state = dfa
                .start_state_forward(&Input::new(input))
                .map_err(|_| WorkLimit)?;
            let mut quit = false;
            for &byte in input.as_bytes() {
                budget.spend(1)?;
                state = dfa.next_state(state, byte);
                if dfa.is_quit_state(state) {
                    quit = true;
                    break;
                }
                if dfa.is_dead_state(state) {
                    return Ok(());
                }

                Self::record_dfa(dfa, state, bits, budget)?;

                if bits[0].count_ones() as usize == self.nfa.pattern_len() {
                    return Ok(());
                }
            }

            if !quit {
                state = dfa.next_eoi_state(state);
                Self::record_dfa(dfa, state, bits, budget)?;
                return Ok(());
            }

            // Unicode word boundaries cannot be approximated on non-ASCII input. Restart with
            // exact Unicode assertions; work already spent by the DFA remains charged.
            bits.fill(0);
        }

        self.scan_nfa(input, bits, budget)
    }

    fn record_dfa(
        dfa: &dense::DFA<Vec<u32>>,
        state: StateID,
        bits: &mut [u64],
        budget: &mut WorkBudget,
    ) -> Result<(), WorkLimit> {
        if dfa.is_match_state(state) {
            budget.spend(dfa.match_len(state))?;
            for index in 0..dfa.match_len(state) {
                let id = dfa.match_pattern(state, index).as_usize();
                bits[id / 64] |= 1 << (id % 64);
            }
        }
        Ok(())
    }

    fn scan_nfa(
        &mut self,
        input: &str,
        bits: &mut [u64],
        budget: &mut WorkBudget,
    ) -> Result<(), WorkLimit> {
        self.stack.clear();
        self.next.clear();
        let bytes = input.as_bytes();
        for at in 0..=bytes.len() {
            budget.spend(1)?;
            self.epoch = self.epoch.wrapping_add(1);

            if self.epoch == 0 {
                self.seen.fill(0);
                self.epoch = 1;
            }

            std::mem::swap(&mut self.stack, &mut self.next);
            self.next.clear();

            if input.is_char_boundary(at) {
                self.stack.push(self.nfa.start_anchored());
            }

            while let Some(id) = self.stack.pop() {
                budget.spend(1)?;
                if self.seen[id.as_usize()] == self.epoch {
                    continue;
                }

                self.seen[id.as_usize()] = self.epoch;

                match self.nfa.state(id) {
                    State::ByteRange { trans } => {
                        if bytes.get(at).is_some_and(|&byte| trans.matches_byte(byte)) {
                            self.next.push(trans.next);
                        }
                    }
                    State::Sparse(transitions) => {
                        if let Some(&byte) = bytes.get(at) {
                            for trans in &*transitions.transitions {
                                budget.spend(1)?;
                                if trans.start > byte {
                                    break;
                                }
                                if trans.matches_byte(byte) {
                                    self.next.push(trans.next);
                                    break;
                                }
                            }
                        }
                    }
                    State::Dense(transitions) => {
                        if let Some(&byte) = bytes.get(at)
                            && let Some(next) = transitions.matches_byte(byte)
                        {
                            self.next.push(next);
                        }
                    }
                    State::Look { look, next } => {
                        if self.nfa.look_matcher().matches(*look, bytes, at) {
                            self.stack.push(*next);
                        }
                    }
                    State::Union { alternates } => {
                        budget.spend(alternates.len())?;
                        self.stack.extend_from_slice(alternates);
                    }
                    State::BinaryUnion { alt1, alt2 } => {
                        self.stack.push(*alt1);
                        self.stack.push(*alt2);
                    }
                    State::Capture { next, .. } => self.stack.push(*next),
                    State::Match { pattern_id } => {
                        if input.is_char_boundary(at) {
                            let index = pattern_id.as_usize();
                            bits[index / 64] |= 1 << (index % 64);
                            if bits[0].count_ones() as usize == self.nfa.pattern_len() {
                                return Ok(());
                            }
                        }
                    }
                    State::Fail => {}
                }
            }
        }

        Ok(())
    }
}

fn build_regex_prefilter(patterns: &[String], case_insensitive: bool) -> Option<AhoCorasick> {
    let mut literals = Vec::new();
    let mut unique = HashSet::new();

    for pattern in patterns {
        let hir = ParserBuilder::new()
            .case_insensitive(case_insensitive)
            .unicode(true)
            .utf8(true)
            .build()
            .parse(pattern)
            .ok()?;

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
        .ascii_case_insensitive(case_insensitive)
        .build(literals)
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
        (Some(prefix_score), Some(suffix_score)) => Some(if prefix_score >= suffix_score {
            prefix
        } else {
            suffix
        }),
    }
}

fn literal_sequence_score(sequence: &Seq) -> Option<(usize, usize)> {
    let literals = sequence.literals()?;
    if literals.is_empty() {
        return None;
    }

    Some((
        literals.iter().map(|literal| literal.len()).min()?,
        usize::MAX - literals.len(),
    ))
}
