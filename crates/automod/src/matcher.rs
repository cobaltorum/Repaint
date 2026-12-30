use aho_corasick::{AhoCorasick, AhoCorasickBuilder, MatchKind as AhoCorasickMatchKind};
use regex_syntax::{ParserBuilder, hir::HirKind};
use repaint_pattern::{
    automod::{RegexSet, WorkBudget, WorkLimit},
    disguises::{Disguises, Reading},
};

use crate::{EngineResult, MAXIMUM_INSPECTION_WORK};

/// Options that determine which regular expressions can share one scan.
#[derive(Clone, Copy, Eq, Hash, PartialEq)]
pub struct RegexGroupKey {
    /// Whether matching preserves letter casing.
    pub case_sensitive: bool,

    /// Whether matching uses Unicode NFKC normalization.
    pub normalize: bool,
}

/// Options that determine which word patterns can share one scan.
#[derive(Clone, Copy, Eq, Hash, PartialEq)]
pub struct WordGroupKey {
    /// Whether matches must start and end at word boundaries.
    pub whole_word: bool,

    /// Whether matching preserves letter casing.
    pub case_sensitive: bool,

    /// Whether matching uses Unicode NFKC normalization.
    pub normalize: bool,
}

/// A group of compatible regular expressions scanned together.
pub struct RegexGroup {
    engine: PatternEngine,
    written: Scan,
    readings: Vec<(Disguises, Scan)>,
    pub normalize: bool,
}

/// A group of compatible word patterns scanned with one Aho-Corasick automaton.
pub struct WordGroup {
    matcher: AhoCorasick,
    written: Scan,
    readings: Vec<(Disguises, Scan)>,
    pub whole_word: bool,
    pub case_sensitive: bool,
    pub normalize: bool,
}

/// What one scan for a message found, so each is made once however many triggers share it.
#[derive(Default)]
struct Scan {
    bits: Vec<u64>,
    generation: u64,
    failed_generation: u64,
}

impl Scan {
    fn new(patterns: usize) -> Self {
        Self {
            bits: vec![0; patterns.div_ceil(u64::BITS as usize)],
            ..Self::default()
        }
    }

    /// Runs a scan unless this message's was already made, remembering one that didn't finish
    /// so it isn't tried again.
    fn run(
        &mut self,
        generation: u64,
        scan: impl FnOnce(&mut [u64]) -> Result<(), WorkLimit>,
    ) -> Result<(), WorkLimit> {
        if self.failed_generation == generation {
            return Err(WorkLimit);
        }
        if self.generation == generation {
            return Ok(());
        }

        self.bits.fill(0);
        if let Err(limit) = scan(&mut self.bits) {
            self.failed_generation = generation;
            return Err(limit);
        }
        self.generation = generation;
        Ok(())
    }

    /// Whether one pattern matched this message. Matches found before a scan ran out of work
    /// still count.
    fn matched(&self, index: usize, generation: u64) -> bool {
        (self.generation == generation || self.failed_generation == generation)
            && has_pattern_bit(&self.bits, index)
    }

    fn memory_usage(&self) -> usize {
        self.bits.capacity() * size_of::<u64>()
    }
}

/// Finds the scan kept for one set of disguises, making it the first time.
fn reading_scan(
    scans: &mut Vec<(Disguises, Scan)>,
    disguises: Disguises,
    words: usize,
) -> &mut Scan {
    let index = scans
        .iter()
        .position(|(kept, _)| *kept == disguises)
        .unwrap_or_else(|| {
            scans.push((
                disguises,
                Scan {
                    bits: vec![0; words],
                    ..Scan::default()
                },
            ));
            scans.len() - 1
        });

    &mut scans[index].1
}

/// Whether a pattern matched the written content, or a reading through these disguises.
fn matched_in(
    written: &Scan,
    readings: &[(Disguises, Scan)],
    index: usize,
    disguises: Disguises,
    generation: u64,
) -> bool {
    written.matched(index, generation)
        || readings
            .iter()
            .any(|(kept, scan)| *kept == disguises && scan.matched(index, generation))
}

enum PatternEngine {
    Regex(Box<RegexSet>),
    Literal(AhoCorasick),
}

impl RegexGroup {
    /// Compiles compatible patterns into the cheapest safe matching engine.
    pub fn new(patterns: &[String], key: RegexGroupKey) -> EngineResult<Self> {
        let engine = build_pattern_engine(patterns, !key.case_sensitive)?;

        Ok(Self {
            engine,
            written: Scan::new(patterns.len()),
            readings: Vec::new(),
            normalize: key.normalize,
        })
    }

    /// Scans input once for the supplied message generation.
    pub fn scan(
        &mut self,
        input: &str,
        generation: u64,
        budget: &mut WorkBudget,
    ) -> Result<(), WorkLimit> {
        let engine = &mut self.engine;

        self.written.run(generation, |bits| {
            scan_patterns(engine, input, bits, budget)
        })
    }

    /// Scans a message's readings once for each set of disguises, apart from the written
    /// content's budget, within what each reading and all of a message's may cost. A reading
    /// where only whole words may match is skipped, since an expression has no words to keep
    /// to.
    pub fn scan_readings(
        &mut self,
        disguises: Disguises,
        readings: &[Reading],
        generation: u64,
        shared: &mut WorkBudget,
    ) -> Result<(), WorkLimit> {
        let words = self.written.bits.len();
        let engine = &mut self.engine;

        reading_scan(&mut self.readings, disguises, words).run(generation, |bits| {
            // The engine clears what it writes to, so each reading's matches are added.
            let mut found = vec![0; words];

            for reading in readings.iter().filter(|reading| !reading.whole_words_only) {
                found.fill(0);

                let result = within_reading_budget(shared, |budget| {
                    scan_patterns(engine, &reading.text, &mut found, budget)
                });

                for (bits, found) in bits.iter_mut().zip(&found) {
                    *bits |= found;
                }
                result?;
            }

            Ok(())
        })
    }

    /// Returns whether one original pattern matched, as written or through these disguises.
    pub fn matched(&self, index: usize, disguises: Disguises, generation: u64) -> bool {
        matched_in(&self.written, &self.readings, index, disguises, generation)
    }

    /// Returns approximate native memory retained by this group.
    pub fn memory_usage(&self) -> usize {
        pattern_engine_memory(&self.engine) + self.written.memory_usage()
    }
}

impl WordGroup {
    /// Compiles compatible word patterns into one literal matcher.
    pub fn new(patterns: &[String], key: WordGroupKey) -> EngineResult<Self> {
        let matcher = build_literal_matcher(patterns.to_vec())?;

        Ok(Self {
            matcher,
            written: Scan::new(patterns.len()),
            readings: Vec::new(),
            whole_word: key.whole_word,
            case_sensitive: key.case_sensitive,
            normalize: key.normalize,
        })
    }

    /// Scans input once for the supplied message generation.
    pub fn scan(
        &mut self,
        input: &str,
        generation: u64,
        budget: &mut WorkBudget,
    ) -> Result<(), WorkLimit> {
        let (matcher, whole_word) = (&self.matcher, self.whole_word);

        self.written.run(generation, |bits| {
            fill_literal_pattern_bits(matcher, input, bits, whole_word, budget)
        })
    }

    /// Scans a message's readings once for each set of disguises, apart from the written
    /// content's budget, within what each reading and all of a message's may cost.
    pub fn scan_readings(
        &mut self,
        disguises: Disguises,
        readings: &[Reading],
        generation: u64,
        shared: &mut WorkBudget,
    ) -> Result<(), WorkLimit> {
        let words = self.written.bits.len();
        let (matcher, whole_word) = (&self.matcher, self.whole_word);

        reading_scan(&mut self.readings, disguises, words).run(generation, |bits| {
            for reading in readings {
                within_reading_budget(shared, |budget| {
                    fill_literal_pattern_bits(
                        matcher,
                        &reading.text,
                        bits,
                        whole_word || reading.whole_words_only,
                        budget,
                    )
                })?;
            }

            Ok(())
        })
    }

    /// Returns whether one original pattern matched, as written or through these disguises.
    pub fn matched(&self, index: usize, disguises: Disguises, generation: u64) -> bool {
        matched_in(&self.written, &self.readings, index, disguises, generation)
    }

    /// Returns approximate native memory retained by this group.
    pub fn memory_usage(&self) -> usize {
        self.matcher.memory_usage() + self.written.memory_usage()
    }
}

/// Scans one reading, which may cost no more than the written content may, nor more than what
/// is left for all of a message's readings.
fn within_reading_budget(
    shared: &mut WorkBudget,
    scan: impl FnOnce(&mut WorkBudget) -> Result<(), WorkLimit>,
) -> Result<(), WorkLimit> {
    let allowed = MAXIMUM_INSPECTION_WORK.min(shared.remaining());
    let mut budget = WorkBudget::new(allowed);
    let result = scan(&mut budget);

    shared.spend(allowed - budget.remaining())?;
    result
}

fn scan_patterns(
    engine: &mut PatternEngine,
    input: &str,
    bits: &mut [u64],
    budget: &mut WorkBudget,
) -> Result<(), WorkLimit> {
    match engine {
        PatternEngine::Regex(engine) => engine.scan(input, bits, budget),
        PatternEngine::Literal(matcher) => {
            fill_literal_pattern_bits(matcher, input, bits, false, budget)
        }
    }
}

fn build_pattern_engine(
    patterns: &[String],
    case_insensitive: bool,
) -> EngineResult<PatternEngine> {
    if patterns.is_empty() {
        return Err("At least one regular expression is required.".to_owned());
    }
    for pattern in patterns {
        repaint_pattern::automod::validate_pattern(pattern, case_insensitive)?;
    }
    if let Some(literals) = parse_literals(patterns)
        && (!case_insensitive || literals.iter().all(|literal| literal.is_ascii()))
    {
        return AhoCorasickBuilder::new()
            .match_kind(AhoCorasickMatchKind::Standard)
            .ascii_case_insensitive(case_insensitive)
            .build(literals)
            .map(PatternEngine::Literal)
            .map_err(|error| error.to_string());
    }
    RegexSet::new(patterns, case_insensitive).map(|engine| PatternEngine::Regex(Box::new(engine)))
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

fn build_literal_matcher(patterns: Vec<String>) -> EngineResult<AhoCorasick> {
    AhoCorasickBuilder::new()
        .match_kind(AhoCorasickMatchKind::Standard)
        .build(patterns)
        .map_err(|error| error.to_string())
}

fn fill_literal_pattern_bits(
    matcher: &AhoCorasick,
    input: &str,
    output: &mut [u64],
    whole_word: bool,
    budget: &mut WorkBudget,
) -> Result<(), WorkLimit> {
    budget.spend(input.len())?;
    let mut remaining = matcher.patterns_len();
    for matched in matcher.find_overlapping_iter(input) {
        budget.spend(1)?;
        if has_pattern_bit(output, matched.pattern().as_usize()) {
            continue;
        }
        if whole_word && !is_word_boundary(input, matched.start(), matched.end()) {
            continue;
        }

        set_pattern_bit(output, matched.pattern().as_usize());
        remaining -= 1;
        if remaining == 0 {
            break;
        }
    }
    Ok(())
}

fn is_word_boundary(input: &str, start: usize, end: usize) -> bool {
    let before = input[..start].chars().next_back();
    let after = input[end..].chars().next();

    !before.is_some_and(is_word_character) && !after.is_some_and(is_word_character)
}

fn is_word_character(character: char) -> bool {
    character.is_alphanumeric() || character == '_'
}

fn set_pattern_bit(output: &mut [u64], index: usize) {
    output[index / u64::BITS as usize] |= 1 << (index % u64::BITS as usize);
}

fn has_pattern_bit(bits: &[u64], index: usize) -> bool {
    bits[index / u64::BITS as usize] & (1 << (index % u64::BITS as usize)) != 0
}

fn pattern_engine_memory(engine: &PatternEngine) -> usize {
    match engine {
        PatternEngine::Regex(engine) => engine.memory_usage(),
        PatternEngine::Literal(matcher) => matcher.memory_usage(),
    }
}
