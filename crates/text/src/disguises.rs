//! Readings of a text that see through common disguises, to be matched beside the text as
//! written.
//!
//! Each disguise is its own switch, and a reading only ever adds a way to match: callers always
//! match the text as written too. Configured words are read with [`read_entry`], which never
//! reads leetspeak or joins letters, so an entry like `r34` stays itself.

use std::borrow::Cow;

use unicode_normalization::{UnicodeNormalization, char::is_combining_mark};
use unicode_script::{Script, UnicodeScript};
use unicode_security::{GeneralSecurityProfile, MixedScript, confusable_detection::skeleton};

/// Which disguises to see through.
#[derive(Clone, Copy, Debug, Default, Eq, Hash, PartialEq)]
pub struct Disguises {
    /// Letters from other alphabets, or styled and full-width ones, standing in for look-alikes.
    pub confusables: bool,

    /// Invisible characters, and letters buried under stacked marks.
    pub hidden_characters: bool,

    /// Digits and symbols standing in for letters.
    pub leetspeak: bool,

    /// Letters split apart by spaces or punctuation.
    pub spaced_letters: bool,
}

impl Disguises {
    /// Whether any disguise is looked for.
    pub fn any(self) -> bool {
        self.confusables || self.hidden_characters || self.leetspeak || self.spaced_letters
    }
}

/// One reading of a text.
#[derive(Debug, Eq, PartialEq)]
pub struct Reading {
    /// The text as read.
    pub text: String,

    /// Whether only whole words may match here. Removing the punctuation inside words can run
    /// two words together, as in `this,hit`, so part of a word here may not be one as written.
    pub whole_words_only: bool,
}

/// This many stacked marks in a row mean a word is buried under them.
const BURYING_MARK_RUN: usize = 3;

/// The fewest single letters in a row that are read as one word.
const MINIMUM_SPACED_LETTERS: usize = 3;

/// The longest Discord markup, such as a custom emoji, that is set aside.
const MAXIMUM_MARKUP_LENGTH: usize = 100;

/// Reads a configured word the way messages are read. Only look-alikes and hidden characters are
/// read here, since reading leetspeak or joining letters would change what the word means.
///
/// A word that would read as nothing is kept as it is, since an empty word matches everything.
pub fn read_entry(entry: &str, case_sensitive: bool, disguises: Disguises) -> String {
    let mut read = Cow::Borrowed(entry);

    if disguises.hidden_characters {
        read = Cow::Owned(reveal(&read));
    }

    if disguises.confusables {
        read = Cow::Owned(fold_lookalikes(&read, case_sensitive));
    }

    if read.trim().is_empty() {
        entry.to_owned()
    } else {
        read.into_owned()
    }
}

/// The other readings of a text, each listed once and none of them blank. The text as written is
/// not among them. Case and normalization are the caller's, applied before this.
///
/// Discord's own markup, such as a mention's ID, is set aside first, so its digits are never
/// read as letters.
pub fn readings(content: &str, case_sensitive: bool, disguises: Disguises) -> Vec<Reading> {
    if !disguises.any() {
        return Vec::new();
    }

    let plain = without_markup(content);
    let start = if disguises.hidden_characters {
        reveal(&plain)
    } else {
        plain.clone().into_owned()
    };
    let mut forms = vec![start];

    if disguises.confusables {
        forms.push(fold_lookalikes(&forms[0], case_sensitive));
    }

    if disguises.spaced_letters {
        extend(&mut forms, join_spaced_letters);
    }

    if disguises.leetspeak {
        extend(&mut forms, read_leetspeak);
    }

    let mut readings: Vec<Reading> = Vec::new();
    let mut add = |text: String, whole_words_only: bool| {
        if text != content
            && text != plain
            && !text.trim().is_empty()
            && !readings.iter().any(|reading| reading.text == text)
        {
            readings.push(Reading {
                text,
                whole_words_only,
            });
        }
    };

    let stripped = if disguises.spaced_letters {
        std::iter::once(plain.as_ref())
            .chain(forms.iter().map(String::as_str))
            .filter_map(strip_inner_punctuation)
            .collect()
    } else {
        Vec::new()
    };

    for form in forms {
        add(form, false);
    }

    for form in stripped {
        add(form, true);
    }

    readings
}

/// Adds each form's other reading, where it has one.
fn extend(forms: &mut Vec<String>, read: impl Fn(&str) -> Option<String>) {
    let more: Vec<String> = forms.iter().filter_map(|form| read(form)).collect();
    forms.extend(more);
}

/// Replaces mentions, custom emojis, timestamps, and command links with a space.
fn without_markup(text: &str) -> Cow<'_, str> {
    if !text.contains('<') {
        return Cow::Borrowed(text);
    }

    let mut output = String::with_capacity(text.len());
    let mut rest = text;

    while let Some(start) = rest.find('<') {
        output.push_str(&rest[..start]);
        let tail = &rest[start..];

        match tail.find('>').filter(|end| is_markup(&tail[1..*end])) {
            Some(end) => {
                output.push(' ');
                rest = &tail[end + 1..];
            }
            None => {
                output.push('<');
                rest = &tail[1..];
            }
        }
    }

    output.push_str(rest);

    Cow::Owned(output)
}

fn is_markup(inner: &str) -> bool {
    if inner.len() > MAXIMUM_MARKUP_LENGTH || inner.contains('<') {
        return false;
    }

    let is_id = |id: &str| !id.is_empty() && id.bytes().all(|byte| byte.is_ascii_digit());

    if let Some(id) = inner.strip_prefix('#') {
        return is_id(id);
    }
    if let Some(id) = inner.strip_prefix('@') {
        return is_id(id.trim_start_matches(['!', '&']));
    }
    if let Some(time) = inner
        .strip_prefix("t:")
        .or_else(|| inner.strip_prefix("T:"))
    {
        let seconds = time.split(':').next().unwrap_or_default();
        return is_id(seconds.trim_start_matches('-'));
    }
    if let Some(command) = inner.strip_prefix('/') {
        return command.rsplit_once(':').is_some_and(|(_, id)| is_id(id));
    }

    // A custom emoji: `:name:id`, or `a:name:id` when it moves.
    inner
        .strip_prefix(':')
        .or_else(|| inner.strip_prefix("a:"))
        .or_else(|| inner.strip_prefix("A:"))
        .and_then(|emoji| emoji.split_once(':'))
        .is_some_and(|(name, id)| !name.is_empty() && is_id(id))
}

/// Whether a character shows nothing: Unicode's default-ignorable code points, such as
/// zero-width spaces, and the blank ones outside that list. It is asked of every character
/// several times, so the list is written out here. A test holds it to Unicode's own.
fn is_hidden(character: char) -> bool {
    matches!(
        character,
        // Blank, though not default-ignorable.
        '\u{2800}' | '\u{1D159}'
            | '\u{AD}'
            | '\u{34F}'
            | '\u{61C}'
            | '\u{115F}'..='\u{1160}'
            | '\u{17B4}'..='\u{17B5}'
            | '\u{180B}'..='\u{180F}'
            | '\u{200B}'..='\u{200F}'
            | '\u{202A}'..='\u{202E}'
            | '\u{2060}'..='\u{206F}'
            | '\u{3164}'
            | '\u{FE00}'..='\u{FE0F}'
            | '\u{FEFF}'
            | '\u{FFA0}'
            | '\u{FFF0}'..='\u{FFF8}'
            | '\u{1BCA0}'..='\u{1BCA3}'
            | '\u{1D173}'..='\u{1D17A}'
            | '\u{E0000}'..='\u{E0FFF}'
    )
}

/// Removes hidden characters, and the marks of any word buried under stacked ones.
fn reveal(text: &str) -> String {
    if text.is_ascii() {
        return text.to_owned();
    }

    let mut output = String::with_capacity(text.len());

    for part in text.split_inclusive(char::is_whitespace) {
        let mut run = 0;
        let is_buried = part
            .chars()
            .filter(|character| !is_hidden(*character))
            .any(|character| {
                run = if is_combining_mark(character) {
                    run + 1
                } else {
                    0
                };
                run >= BURYING_MARK_RUN
            });

        output.extend(part.chars().filter(|&character| {
            let is_buried_mark = is_buried && is_combining_mark(character);
            !(is_hidden(character) || is_buried_mark)
        }));
    }

    output
}

/// What a word is made of, when looking for look-alikes in it.
fn is_word_part(character: char) -> bool {
    character.is_alphanumeric()
        || is_combining_mark(character)
        || is_hidden(character)
        || matches!(character, '\'' | '’')
}

/// The scripts that say which alphabet a letter belongs to.
fn letter_script(character: char) -> Option<Script> {
    match character.script() {
        Script::Common | Script::Inherited | Script::Unknown => None,
        script => Some(script),
    }
}

fn letters(word: &str) -> String {
    word.chars()
        .filter(|character| character.is_alphabetic() && !is_hidden(*character))
        .collect()
}

fn mixes_scripts(word: &str) -> bool {
    !letters(word).as_str().is_single_script()
}

/// The script most of the text's letters are written in.
fn dominant_script(text: &str) -> Option<Script> {
    let mut counts: Vec<(Script, usize)> = Vec::new();

    for script in letters(text).chars().filter_map(letter_script) {
        match counts.iter_mut().find(|(counted, _)| *counted == script) {
            Some((_, count)) => *count += 1,
            None => counts.push((script, 1)),
        }
    }

    // The script seen first wins a tie.
    counts
        .into_iter()
        .reduce(|best, next| if next.1 > best.1 { next } else { best })
        .map(|(script, _)| script)
}

/// What a letter looks like in ASCII, going by Unicode's confusables.
fn ascii_prototype(character: char) -> Option<String> {
    let mut buffer = [0; 4];
    let prototype: String = skeleton(character.encode_utf8(&mut buffer)).collect();

    if prototype.is_empty() || !prototype.is_ascii() {
        return None;
    }

    // The table writes an m as `rn`, which would also let `bum` match `burn`.
    Some(if prototype == "rn" {
        "m".to_owned()
    } else {
        prototype
    })
}

/// Reads one letter as the ASCII letter it looks like, trying its other case when only that one
/// has a look-alike.
fn fold_character(character: char, output: &mut String) {
    if character.is_ascii() {
        output.push(character);
        return;
    }

    if let Some(prototype) = ascii_prototype(character) {
        // The table writes a capital I as a small L.
        if prototype == "l" && character.is_uppercase() {
            output.push('I');
        } else {
            output.push_str(&prototype);
        }
        return;
    }

    let other_case = |mapped: String| {
        let mut characters = mapped.chars();
        let first = characters.next()?;
        (characters.next().is_none() && first != character).then_some(first)
    };

    if let Some(upper) = other_case(character.to_uppercase().collect())
        && let Some(prototype) = ascii_prototype(upper)
    {
        output.push_str(&prototype.to_lowercase());
    } else if let Some(lower) = other_case(character.to_lowercase().collect())
        && let Some(prototype) = ascii_prototype(lower)
    {
        output.push_str(&prototype.to_uppercase());
    } else {
        output.push(character);
    }
}

/// Reads look-alikes as the letters they imitate.
///
/// A word is only folded when it mixes alphabets, or when it reads wholly as ASCII among Latin
/// text, so ordinary Russian or Greek is left as it is. Styled and full-width letters are read
/// as plain ones.
fn fold_lookalikes(text: &str, case_sensitive: bool) -> String {
    if text.is_ascii() {
        return text.to_owned();
    }

    let styled: String = text.nfkc().collect();
    let words = || {
        styled
            .split(|character| !is_word_part(character))
            .filter(|word| !word.is_empty())
    };
    let is_mostly_latin = dominant_script(&styled) == Some(Script::Latin);
    let has_mixed_word = words().any(mixes_scripts);
    let mut output = String::with_capacity(styled.len());
    let mut word_start = None;

    let fold_word = |word: &str, output: &mut String| {
        if word.is_ascii() {
            output.push_str(word);
            return;
        }

        let letters = letters(word);
        let is_mixed = mixes_scripts(word);

        if !is_mixed {
            let is_latin_word = letters
                .chars()
                .all(|letter| matches!(letter_script(letter), None | Some(Script::Latin)));
            let in_latin_text = is_mostly_latin || has_mixed_word || is_latin_word;
            let has_unusual_letter = word
                .chars()
                .any(|character| !character.is_ascii() && !character.identifier_allowed());

            if letters.chars().count() < 2
                || !in_latin_text
                || (is_latin_word && !has_unusual_letter)
            {
                output.push_str(word);
                return;
            }
        }

        let mut folded = String::with_capacity(word.len());
        for character in word.chars() {
            fold_character(character, &mut folded);
        }

        // A word of one alphabet is only a disguise when all of it reads as ASCII.
        let reads_as_ascii = folded
            .chars()
            .all(|character| character.is_ascii() || is_hidden(character))
            && folded
                .chars()
                .any(|character| character.is_ascii_alphabetic());

        if is_mixed || reads_as_ascii {
            output.push_str(&folded);
        } else {
            output.push_str(word);
        }
    };

    for (index, character) in styled.char_indices() {
        if is_word_part(character) {
            word_start.get_or_insert(index);
        } else {
            if let Some(start) = word_start.take() {
                fold_word(&styled[start..index], &mut output);
            }
            output.push(character);
        }
    }

    if let Some(start) = word_start {
        fold_word(&styled[start..], &mut output);
    }

    if case_sensitive {
        output
    } else {
        output.to_lowercase()
    }
}

/// The letter a digit or symbol stands in for.
fn leet_letter(character: char) -> Option<char> {
    Some(match character {
        '0' => 'o',
        '1' => 'i',
        '3' => 'e',
        '4' => 'a',
        '5' => 's',
        '7' => 't',
        '@' => 'a',
        '$' => 's',
        '!' => 'i',
        _ => return None,
    })
}

/// Reads digits and symbols as letters, in words that have a letter. A number alone stays a
/// number, and a link stays as it is. Returns nothing when no word changes.
fn read_leetspeak(text: &str) -> Option<String> {
    let mut output = String::with_capacity(text.len());
    let mut changed = false;

    for part in text.split_inclusive(char::is_whitespace) {
        if part.contains("://") || !part.chars().any(char::is_alphabetic) {
            output.push_str(part);
            continue;
        }

        for character in part.chars() {
            let read = leet_letter(character);
            changed |= read.is_some();
            output.push(read.unwrap_or(character));
        }
    }

    changed.then_some(output)
}

/// The single letter or digit a token holds, apart from punctuation around it.
fn single_letter(token: &str) -> Option<&str> {
    let core = token.trim_matches(|character: char| !character.is_alphanumeric());
    let mut characters = core
        .chars()
        .filter(|character| !is_combining_mark(*character));

    (characters.next().is_some() && characters.next().is_none()).then_some(core)
}

/// Joins runs of single letters, as in `f r e e`, keeping the punctuation around each run.
/// Returns nothing when there is no run long enough.
fn join_spaced_letters(text: &str) -> Option<String> {
    let tokens: Vec<&str> = text.split_whitespace().collect();
    let mut output: Vec<String> = Vec::with_capacity(tokens.len());
    let mut changed = false;
    let mut index = 0;

    while index < tokens.len() {
        let run = tokens[index..]
            .iter()
            .map_while(|token| single_letter(token))
            .collect::<Vec<_>>();

        if run.len() < MINIMUM_SPACED_LETTERS {
            output.push(tokens[index].to_owned());
            index += 1;
            continue;
        }

        let first = tokens[index];
        let last = tokens[index + run.len() - 1];
        let before = &first[..first.find(run[0]).unwrap_or_default()];
        let after = last
            .rfind(run[run.len() - 1])
            .map_or("", |start| &last[start + run[run.len() - 1].len()..]);

        output.push(format!("{before}{}{after}", run.concat()));
        changed = true;
        index += run.len();
    }

    changed.then(|| output.join(" "))
}

/// Removes the punctuation inside each word, as in `s.h.i.t`, leaving what surrounds it. Hidden
/// characters stay, being a disguise of their own, and links are left as they are. Returns
/// nothing when no word changes.
fn strip_inner_punctuation(text: &str) -> Option<String> {
    let mut output = String::with_capacity(text.len());
    let mut changed = false;

    for part in text.split_inclusive(char::is_whitespace) {
        let start = part.find(char::is_alphanumeric);
        let end = part
            .char_indices()
            .rev()
            .find(|(_, character)| character.is_alphanumeric() || is_combining_mark(*character))
            .map(|(index, character)| index + character.len_utf8());

        let (Some(start), Some(end)) = (start, end) else {
            output.push_str(part);
            continue;
        };
        if part.contains("://") {
            output.push_str(part);
            continue;
        }

        output.push_str(&part[..start]);

        for character in part[start..end].chars() {
            if character.is_alphanumeric() || is_combining_mark(character) || is_hidden(character) {
                output.push(character);
            } else {
                changed = true;
            }
        }

        output.push_str(&part[end..]);
    }

    changed.then_some(output)
}

#[cfg(test)]
mod tests {
    use super::*;

    const NONE: Disguises = Disguises {
        confusables: false,
        hidden_characters: false,
        leetspeak: false,
        spaced_letters: false,
    };
    const ALL: Disguises = Disguises {
        confusables: true,
        hidden_characters: true,
        leetspeak: true,
        spaced_letters: true,
    };
    const CONFUSABLES: Disguises = Disguises {
        confusables: true,
        ..NONE
    };
    const HIDDEN: Disguises = Disguises {
        hidden_characters: true,
        ..NONE
    };
    const LEETSPEAK: Disguises = Disguises {
        leetspeak: true,
        ..NONE
    };
    const SPACED: Disguises = Disguises {
        spaced_letters: true,
        ..NONE
    };

    fn texts(content: &str, disguises: Disguises) -> Vec<String> {
        readings(content, false, disguises)
            .into_iter()
            .map(|reading| reading.text)
            .collect()
    }

    /// Whether a reading, matched anywhere, shows the word.
    fn shows(content: &str, word: &str, disguises: Disguises) -> bool {
        readings(content, false, disguises)
            .iter()
            .any(|reading| !reading.whole_words_only && reading.text.contains(word))
    }

    /// Whether a whole-words-only reading has the word as one of its words.
    fn shows_whole(content: &str, word: &str, disguises: Disguises) -> bool {
        readings(content, false, disguises).iter().any(|reading| {
            reading
                .text
                .split(|character: char| !character.is_alphanumeric() && character != '_')
                .any(|found| found == word)
        })
    }

    #[test]
    fn hides_exactly_what_unicode_calls_ignorable_and_two_blanks() {
        let mut buffer = [0; 4];

        for character in '\u{80}'..=char::MAX {
            // The confusable skeleton drops default-ignorable code points, and nothing else.
            let is_ignorable = skeleton(character.encode_utf8(&mut buffer))
                .next()
                .is_none();

            assert_eq!(
                is_hidden(character),
                is_ignorable || matches!(character, '\u{2800}' | '\u{1D159}'),
                "U+{:04X}",
                character as u32
            );
        }
    }

    #[test]
    fn reads_nothing_more_with_every_disguise_off() {
        for content in ["h3llo b a d", "раураl", "fr\u{200B}ee", "<@123> s.h.i.t"] {
            assert!(readings(content, false, NONE).is_empty(), "{content}");
        }
    }

    #[test]
    fn folds_words_that_mix_alphabets_or_imitate_latin_ones() {
        assert!(shows("verify your раураl account", "paypal", CONFUSABLES));
        assert!(shows(
            "нот business: busіnеss",
            "hot business: business",
            CONFUSABLES
        ));
        assert!(shows("get ｆｒｅｅ 𝐜𝐫𝐲𝐩𝐭𝐨", "free crypto", CONFUSABLES));

        // Latin letters that only imitate the usual ones.
        assert!(shows("\u{0261}\u{0251}me on", "game", CONFUSABLES));
    }

    #[test]
    fn leaves_ordinary_text_in_other_alphabets_alone() {
        for content in [
            "это сор и нот",
            "το ονομα του",
            "これは日本語の文章です",
            "한국어 문장입니다",
            "مرحبا بكم في الخادم",
            "café déjà vu naïve",
        ] {
            let read = readings(content, false, ALL);

            assert!(read.is_empty(), "{content}: {read:?}");
        }
    }

    #[test]
    fn keeps_an_m_an_m() {
        assert!(shows("buм", "bum", CONFUSABLES));
        assert!(!shows("buм", "burn", CONFUSABLES));
    }

    #[test]
    fn keeps_a_capital_i_when_case_matters() {
        let read = readings("\u{0406}CE", true, CONFUSABLES);

        assert!(read.iter().any(|reading| reading.text == "ICE"), "{read:?}");
    }

    #[test]
    fn reveals_hidden_characters_and_buried_letters() {
        assert!(shows("fr\u{200B}ee ni\u{00AD}tro", "free nitro", HIDDEN));
        assert!(shows(
            "cr\u{0338}\u{0348}\u{0356}\u{0361}ypto",
            "crypto",
            HIDDEN
        ));
        assert!(texts("é nicely", HIDDEN).is_empty());
    }

    #[test]
    fn reads_leetspeak_only_in_words_with_letters() {
        assert!(shows("h3ll0 w0rld", "hello world", LEETSPEAK));
        assert!(shows("@ss", "ass", LEETSPEAK));
        assert!(texts("455 7 100% 5,000 $455 !!!", LEETSPEAK).is_empty());
        assert!(texts("https://example.com/a4s5", LEETSPEAK).is_empty());
    }

    #[test]
    fn never_reads_discords_markup() {
        let content = "<@123456789012345678> <#4455> <@&5> <t:1700000455:R> </ping:99455>";

        assert!(texts(content, ALL).is_empty(), "{:?}", texts(content, ALL));
        assert!(!shows("<a:fr33:123> hi <:b4d:455>", "bad", LEETSPEAK));
        assert!(shows("<3 h3llo", "hello", LEETSPEAK));
    }

    #[test]
    fn joins_three_or_more_single_letters() {
        assert!(shows("get f r e e stuff", "get free stuff", SPACED));
        assert!(shows("say b. a. d!", "say bad!", SPACED));
        assert!(texts("i a go", SPACED).is_empty());
        assert!(texts("this hit", SPACED).is_empty());
    }

    #[test]
    fn reads_punctuation_inside_words_only_for_whole_words() {
        let read = readings("s.h.i.t happens", false, SPACED);

        assert!(shows_whole("s.h.i.t happens", "shit", SPACED));
        assert!(shows_whole("b_a-d", "bad", SPACED));
        assert!(
            read.iter()
                .all(|reading| reading.whole_words_only || !reading.text.contains("shit"))
        );

        // Hidden characters are another disguise's to remove.
        assert!(!shows_whole("pay\u{200B}pal", "paypal", SPACED));

        // Two words run together hold no new whole word.
        assert!(!shows("this,hit", "shit", SPACED));
        assert!(!shows_whole("this,hit", "shit", SPACED));
    }

    #[test]
    fn combines_disguises() {
        assert!(shows("f r 3 3 n1tr0", "free nitro", ALL));
        assert!(shows_whole("n.1.t.r.0", "nitro", ALL));
        assert!(shows("fr\u{200B}33 раураl", "free paypal", ALL));
    }

    #[test]
    fn lists_each_reading_once_and_none_blank() {
        let read = texts("b4d b4d \u{200B}", ALL);
        let mut unique = read.clone();
        unique.sort();
        unique.dedup();

        assert_eq!(read.len(), unique.len());
        assert!(read.iter().all(|text| !text.trim().is_empty()));
        assert!(texts("\u{200B}\u{200B}", ALL).is_empty());
    }

    #[test]
    fn reads_an_entry_without_changing_what_it_means() {
        assert_eq!(read_entry("r34", false, ALL), "r34");
        assert_eq!(read_entry("b a d", false, ALL), "b a d");
        assert_eq!(read_entry("discord.gg", false, ALL), "discord.gg");
        assert_eq!(read_entry("•", false, ALL), "•");
        assert_eq!(read_entry("раураl", false, ALL), "paypal");
        assert_eq!(read_entry("fr\u{200B}ee", false, HIDDEN), "free");
        assert_eq!(read_entry("сор", false, ALL), "сор");

        // A word of nothing would match everything.
        assert_eq!(read_entry("\u{200B}", false, ALL), "\u{200B}");
    }
}
