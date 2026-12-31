use std::collections::HashSet;
use std::ops::RangeInclusive;
use std::sync::LazyLock;

use regex_automata::meta::Regex;
use repaint_text::{is_whitespace, parse_number, trim};
use serde_json::Value;

use super::evaluate::{Operand, Outside, join};
use super::{Base, MAX_LIST_LENGTH, Type};

/// The most times `repeat` repeats its text.
const MAX_REPEATS: f64 = 100.0;

/// The longest text `join` and `repeat` give.
const MAX_JOINED: usize = 2_000;

/// A function that expressions can call.
#[derive(Debug)]
pub(super) struct Function {
    name: &'static str,
    /// How many values it takes.
    pub(super) takes: RangeInclusive<usize>,
    /// Checks the types of its values and says what it gives.
    pub(super) check: fn(&[Type]) -> Result<Type, String>,
    pub(super) run: fn(&[Operand], &mut Outside<'_>) -> Operand,
}

pub(super) fn function(name: &str) -> Option<&'static Function> {
    FUNCTIONS.iter().find(|function| function.name == name)
}

/// The functions' names, for the editor to suggest.
pub fn names() -> impl Iterator<Item = &'static str> {
    FUNCTIONS.iter().map(|function| function.name)
}

/// Requires one of some types.
pub(super) fn one_of(kind: Type, bases: &[Base], message: &str) -> Result<(), String> {
    if bases.contains(&kind.base) {
        return Ok(());
    }
    Err(format!("{message}, not {}", kind.describe()))
}

/// Requires a number that's never empty.
pub(super) fn number(kind: Type, message: &str) -> Result<(), String> {
    one_of(kind, &[Base::Number], message)?;
    if kind.nullable {
        return Err(format!(
            "{message}, but this value may be empty. Use coalesce(value, 0) to give it a fallback"
        ));
    }
    Ok(())
}

fn text(kind: Type, message: &str) -> Result<(), String> {
    one_of(kind, &[Base::Text, Base::Empty], message)
}

/// Requires text or a number, which lists keep as text.
fn item(kind: Type, message: &str) -> Result<(), String> {
    one_of(kind, &[Base::Text, Base::Number, Base::Empty], message)
}

fn list(kind: Type, message: &str) -> Result<(), String> {
    one_of(kind, &[Base::List], message)
}

fn changes_text(kinds: &[Type]) -> Result<Type, String> {
    text(kinds[0], "this function needs text")?;
    Ok(Type {
        base: Base::Text,
        nullable: kinds[0].nullable,
    })
}

fn changes_number(kinds: &[Type]) -> Result<Type, String> {
    number(kinds[0], "this function needs a number")?;
    Ok(Type::NUMBER)
}

fn picks_number(kinds: &[Type]) -> Result<Type, String> {
    for kind in kinds {
        number(*kind, "min() and max() need numbers")?;
    }
    Ok(Type::NUMBER)
}

fn compares_text(kinds: &[Type]) -> Result<Type, String> {
    for kind in kinds {
        text(*kind, "text checks need text")?;
    }
    Ok(Type::BOOLEAN)
}

/// Takes text first, and numbers after it.
fn text_then_numbers(kinds: &[Type]) -> Result<Type, String> {
    text(kinds[0], "this function needs text there")?;
    for kind in &kinds[1..] {
        number(*kind, "this function needs a number there")?;
    }
    Ok(Type::TEXT)
}

fn only_text(kinds: &[Type]) -> Result<Type, String> {
    for kind in kinds {
        text(*kind, "this function needs text")?;
    }
    Ok(Type::TEXT)
}

/// The type that values share, leaving out those that are always empty.
fn shared_base(kinds: &[Type], message: &str) -> Result<Base, String> {
    let mut bases = kinds.iter().map(|kind| kind.base);
    let mut bases = bases.by_ref().filter(|base| *base != Base::Empty);
    let Some(first) = bases.next() else {
        return Ok(Base::Empty);
    };
    if bases.any(|base| base != first) {
        return Err(message.to_owned());
    }
    Ok(first)
}

fn change_text(value: &Operand, change: fn(&str) -> String) -> Operand {
    match value {
        Operand::Empty => Operand::Empty,
        _ => Operand::Text(change(&value.text())),
    }
}

/// A test of two texts, which nothing else passes.
fn test_text(values: &[Operand], test: fn(&str, &str) -> bool) -> Operand {
    Operand::Boolean(
        matches!(values, [Operand::Text(first), Operand::Text(second)] if test(first, second)),
    )
}

fn new_list(items: impl IntoIterator<Item = impl Into<Value>>) -> Operand {
    let items = items.into_iter().take(MAX_LIST_LENGTH);
    Operand::List(items.map(Into::into).collect())
}

fn text_or_empty(text: Option<impl Into<String>>) -> Operand {
    text.map_or(Operand::Empty, |text| Operand::Text(text.into()))
}

/// The item at a position counted from 1. Halves aren't positions.
fn at<T: Clone>(items: &[T], position: f64) -> Option<T> {
    let is_position = position >= 1.0 && position.fract() == 0.0;
    is_position
        .then(|| items.get(position as usize - 1).cloned())
        .flatten()
}

/// Cuts text to `MAX_JOINED` characters as JavaScript counts them, without splitting any.
fn cut(mut text: String) -> String {
    let mut length = 0;
    let end = text.char_indices().find(|(_, character)| {
        length += character.len_utf16();
        length > MAX_JOINED
    });
    if let Some((end, _)) = end {
        text.truncate(end);
    }
    text
}

fn words(text: &str) -> impl Iterator<Item = &str> {
    text.split(is_whitespace).filter(|word| !word.is_empty())
}

/// The lowest or highest number, or not a number when one of them isn't.
fn pick_number(values: &[Operand], pick: fn(f64, f64) -> f64) -> Operand {
    let numbers = values.iter().map(Operand::number);
    let picked = numbers.reduce(|left, right| {
        if left.is_nan() || right.is_nan() {
            f64::NAN
        } else {
            pick(left, right)
        }
    });
    Operand::Number(picked.unwrap_or_default())
}

/// A random position in a list.
fn random_index(length: usize, outside: &mut Outside<'_>) -> usize {
    (((outside.random)() * length as f64) as usize).min(length.saturating_sub(1))
}

static FUNCTIONS: [Function; 37] = [
    Function {
        name: "lower",
        takes: 1..=1,
        check: changes_text,
        run: |values, _| change_text(&values[0], str::to_lowercase),
    },
    Function {
        name: "upper",
        takes: 1..=1,
        check: changes_text,
        run: |values, _| change_text(&values[0], str::to_uppercase),
    },
    Function {
        name: "trim",
        takes: 1..=1,
        check: changes_text,
        run: |values, _| change_text(&values[0], |text| trim(text).to_owned()),
    },
    Function {
        name: "length",
        takes: 1..=1,
        check: |kinds| {
            one_of(
                kinds[0],
                &[Base::Text, Base::Items, Base::List, Base::Empty],
                "length() needs text or a list",
            )?;
            Ok(Type::NUMBER)
        },
        run: |values, _| {
            Operand::Number(match &values[0] {
                Operand::List(items) => items.len(),
                other => repaint_text::length(&other.text()),
            } as f64)
        },
    },
    Function {
        name: "round",
        takes: 1..=1,
        check: changes_number,
        // JavaScript rounds halves up, also below zero.
        run: |values, _| {
            let number = values[0].number();
            Operand::Number(if number.fract() == -0.5 {
                number.ceil()
            } else {
                number.round()
            })
        },
    },
    Function {
        name: "floor",
        takes: 1..=1,
        check: changes_number,
        run: |values, _| Operand::Number(values[0].number().floor()),
    },
    Function {
        name: "ceil",
        takes: 1..=1,
        check: changes_number,
        run: |values, _| Operand::Number(values[0].number().ceil()),
    },
    Function {
        name: "abs",
        takes: 1..=1,
        check: changes_number,
        run: |values, _| Operand::Number(values[0].number().abs()),
    },
    Function {
        name: "min",
        takes: 2..=16,
        check: picks_number,
        run: |values, _| pick_number(values, f64::min),
    },
    Function {
        name: "max",
        takes: 2..=16,
        check: picks_number,
        run: |values, _| pick_number(values, f64::max),
    },
    Function {
        name: "coalesce",
        takes: 2..=16,
        check: |kinds| {
            Ok(Type {
                base: shared_base(kinds, "coalesce() values must share one type")?,
                nullable: kinds.last().is_some_and(|kind| kind.nullable),
            })
        },
        run: |values, _| {
            let first = values.iter().find(|value| **value != Operand::Empty);
            first.cloned().unwrap_or(Operand::Empty)
        },
    },
    Function {
        name: "if",
        takes: 3..=3,
        check: |kinds| {
            Ok(Type {
                base: shared_base(&kinds[1..], "if() values must share one type")?,
                nullable: kinds[1..]
                    .iter()
                    .any(|kind| kind.nullable || kind.base == Base::Empty),
            })
        },
        run: |values, _| values[if values[0].is_truthy() { 1 } else { 2 }].clone(),
    },
    Function {
        name: "contains",
        takes: 2..=2,
        check: |kinds| {
            if kinds[0].base != Base::List {
                return compares_text(kinds);
            }
            item(kinds[1], "contains() needs the text to find")?;
            Ok(Type::BOOLEAN)
        },
        run: |values, _| match &values[0] {
            list @ Operand::List(_) => Operand::Boolean(list.items().contains(&values[1].text())),
            _ => test_text(values, |text, part| text.contains(part)),
        },
    },
    Function {
        name: "list",
        takes: 0..=MAX_LIST_LENGTH,
        check: |kinds| {
            for kind in kinds {
                item(*kind, "list() needs text or numbers")?;
            }
            Ok(Type::LIST)
        },
        run: |values, _| new_list(values.iter().map(Operand::text)),
    },
    Function {
        name: "split",
        takes: 2..=2,
        check: |kinds| {
            item(kinds[0], "split() needs text to split")?;
            item(kinds[1], "split() needs the text to split at")?;
            Ok(Type::LIST)
        },
        run: |values, _| {
            let (text, separator) = (values[0].text(), values[1].text());
            if text.is_empty() || separator.is_empty() {
                new_list(text.chars().map(String::from))
            } else {
                new_list(text.split(&separator))
            }
        },
    },
    Function {
        name: "join",
        takes: 2..=2,
        check: |kinds| {
            list(kinds[0], "join() needs a list of text first")?;
            item(kinds[1], "join() needs the text to put between items")?;
            Ok(Type::TEXT)
        },
        run: |values, _| Operand::Text(cut(join(values[0].items(), &values[1].text()))),
    },
    Function {
        name: "item",
        takes: 2..=2,
        check: |kinds| {
            list(kinds[0], "item() needs a list of text first")?;
            number(kinds[1], "item() needs a position")?;
            Ok(Type {
                base: Base::Text,
                nullable: true,
            })
        },
        run: |values, _| text_or_empty(at(&values[0].items(), values[1].number().floor())),
    },
    Function {
        name: "pick",
        takes: 1..=1,
        check: |kinds| {
            list(kinds[0], "pick() needs a list of text")?;
            Ok(Type {
                base: Base::Text,
                nullable: true,
            })
        },
        run: |values, outside| {
            let mut items = values[0].items();
            if items.is_empty() {
                return Operand::Empty;
            }
            let index = random_index(items.len(), outside);
            Operand::Text(items.swap_remove(index))
        },
    },
    Function {
        name: "shuffle",
        takes: 1..=1,
        check: |kinds| {
            list(kinds[0], "shuffle() needs a list of text")?;
            Ok(Type::LIST)
        },
        run: |values, outside| {
            let mut items = values[0].items();
            for index in (1..items.len()).rev() {
                items.swap(index, random_index(index + 1, outside));
            }
            new_list(items)
        },
    },
    Function {
        name: "append",
        takes: 2..=2,
        check: |kinds| {
            list(kinds[0], "append() needs a list of text first")?;
            item(kinds[1], "append() needs the text to add")?;
            Ok(Type::LIST)
        },
        run: |values, _| new_list(values[0].items().into_iter().chain([values[1].text()])),
    },
    Function {
        name: "remove",
        takes: 2..=2,
        check: |kinds| {
            list(kinds[0], "remove() needs a list of text first")?;
            item(kinds[1], "remove() needs the text to remove")?;
            Ok(Type::LIST)
        },
        run: |values, _| {
            let removed = values[1].text();
            new_list(
                values[0]
                    .items()
                    .into_iter()
                    .filter(|item| *item != removed),
            )
        },
    },
    Function {
        name: "starts_with",
        takes: 2..=2,
        check: compares_text,
        run: |values, _| test_text(values, |text, part| text.starts_with(part)),
    },
    Function {
        name: "ends_with",
        takes: 2..=2,
        check: compares_text,
        run: |values, _| test_text(values, |text, part| text.ends_with(part)),
    },
    Function {
        name: "exists",
        takes: 1..=1,
        check: |_| Ok(Type::BOOLEAN),
        run: |values, _| Operand::Boolean(values[0] != Operand::Empty),
    },
    Function {
        name: "number",
        takes: 1..=1,
        check: |kinds| {
            item(kinds[0], "number() needs text or a number")?;
            Ok(Type {
                base: Base::Number,
                nullable: true,
            })
        },
        run: |values, _| match &values[0] {
            Operand::Number(number) => Operand::Number(*number),
            other => parse_number(&other.text()).map_or(Operand::Empty, Operand::Number),
        },
    },
    Function {
        name: "text",
        takes: 1..=1,
        check: |_| Ok(Type::TEXT),
        run: |values, _| Operand::Text(values[0].text()),
    },
    Function {
        name: "now",
        takes: 0..=0,
        check: |_| Ok(Type::NUMBER),
        run: |_, outside| Operand::Number(outside.now as f64),
    },
    Function {
        name: "random",
        takes: 2..=2,
        check: |kinds| {
            for kind in kinds {
                number(*kind, "random() needs the lowest and highest numbers")?;
            }
            Ok(Type::NUMBER)
        },
        run: |values, outside| {
            let (first, second) = (values[0].number(), values[1].number());
            let (low, high) = (first.min(second).ceil(), first.max(second).floor());
            Operand::Number(low + ((outside.random)() * (high - low + 1.0)).floor())
        },
    },
    Function {
        name: "char_at",
        takes: 2..=2,
        check: text_then_numbers,
        run: |values, _| {
            let characters: Vec<char> = values[0].text().chars().collect();
            let found = at(&characters, values[1].number());
            Operand::Text(found.map(String::from).unwrap_or_default())
        },
    },
    Function {
        name: "substring",
        takes: 2..=3,
        check: text_then_numbers,
        run: |values, _| {
            let start = values[1].number().floor().max(1.0) as usize - 1;
            let length = values
                .get(2)
                .map_or(usize::MAX, |length| length.number().floor() as usize);
            let text = values[0].text();
            Operand::Text(text.chars().skip(start).take(length).collect())
        },
    },
    Function {
        name: "index_of",
        takes: 2..=2,
        check: |kinds| {
            for kind in kinds {
                text(*kind, "index_of() needs text")?;
            }
            Ok(Type::NUMBER)
        },
        run: |values, _| {
            let text = values[0].text();
            let found = text.find(&values[1].text());
            Operand::Number(found.map_or(0, |index| text[..index].chars().count() + 1) as f64)
        },
    },
    Function {
        name: "replace",
        takes: 3..=3,
        check: only_text,
        run: |values, _| {
            let [text, from, to] = [0, 1, 2].map(|index| values[index].text());
            Operand::Text(if from.is_empty() {
                join(text.chars().map(String::from), &to)
            } else {
                join(text.split(&from), &to)
            })
        },
    },
    Function {
        name: "repeat",
        takes: 2..=2,
        check: text_then_numbers,
        run: |values, _| {
            let count = values[1].number().floor().min(MAX_REPEATS) as usize;
            Operand::Text(cut(join(std::iter::repeat_n(values[0].text(), count), "")))
        },
    },
    Function {
        name: "word",
        takes: 2..=2,
        check: text_then_numbers,
        run: |values, _| {
            let text = values[0].text();
            let words: Vec<&str> = words(&text).collect();
            Operand::Text(
                at(&words, values[1].number())
                    .unwrap_or_default()
                    .to_owned(),
            )
        },
    },
    Function {
        name: "word_count",
        takes: 1..=1,
        check: |kinds| {
            text(kinds[0], "word_count() needs text")?;
            Ok(Type::NUMBER)
        },
        run: |values, _| Operand::Number(words(&values[0].text()).count() as f64),
    },
    Function {
        name: "set_char",
        takes: 3..=3,
        check: |kinds| {
            text(kinds[0], "set_char() needs text first")?;
            number(kinds[1], "set_char() needs a position second")?;
            text(kinds[2], "set_char() needs text last")?;
            Ok(Type::TEXT)
        },
        run: |values, _| {
            let mut characters: Vec<String> = values[0].text().chars().map(String::from).collect();
            let position = values[1].number().floor();
            if position >= 1.0
                && let Some(character) = characters.get_mut(position as usize - 1)
            {
                *character = values[2].text();
            }
            Operand::Text(join(characters, ""))
        },
    },
    Function {
        name: "reveal",
        takes: 2..=3,
        check: only_text,
        run: |values, _| {
            static LETTER: LazyLock<Regex> =
                LazyLock::new(|| Regex::new(r"[\p{L}\p{N}]").expect("the pattern is written here"));
            let shown: HashSet<char> = values[1].text().to_lowercase().chars().collect();
            let hidden = match values.get(2) {
                None | Some(Operand::Empty) => "_".to_owned(),
                Some(hidden) => hidden.text(),
            };
            let text = values[0].text();
            let characters = text.chars().map(|character| {
                let mut lower = character.to_lowercase();
                let is_shown = lower.next().is_some_and(|first| shown.contains(&first))
                    && lower.next().is_none();
                let character = character.to_string();
                if !is_shown && LETTER.is_match(&character) {
                    hidden.clone()
                } else {
                    character
                }
            });
            Operand::Text(join(characters, ""))
        },
    },
];
