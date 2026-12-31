use std::sync::Arc;

use repaint_text::{is_permanent, parse_duration, trim};
use twilight_model::id::Id;

use super::{Failure, Flag};
use crate::{
    cache::{
        channel::Channel,
        member::{Member, User},
    },
    discord::Discord,
    ids::{ChannelId, GuildId, RoleId, UserId},
    infractions::Person,
};

/// What a flag starts with.
const PREFIXES: [&str; 3] = ["--", "-", "—"];

/// What's between a flag and its value, besides a space.
const SEPARATORS: [char; 2] = ['=', ':'];

/// What was typed after a command's name. Values are read in order, and one that doesn't fit
/// stays for the next read. Flags may be anywhere.
pub struct Arguments {
    guild_id: GuildId,
    words: Vec<Word>,
    position: usize,
    switches: Vec<String>,
    values: Vec<(String, String)>,
}

#[derive(Debug)]
struct Word {
    /// The spaces before it.
    spaces: usize,
    text: String,
}

impl Arguments {
    pub fn new(guild_id: GuildId, text: &str, flags: &[Flag]) -> Self {
        let mut arguments = Self {
            guild_id,
            words: Vec::new(),
            position: 0,
            switches: Vec::new(),
            values: Vec::new(),
        };

        for word in join_values(split(text), flags) {
            if let Some(key) = switch(&word.text, flags) {
                arguments.switches.push(key.to_owned());
            } else if let Some((key, value)) = with_value(&word.text, flags) {
                arguments.values.push((key.to_owned(), value.to_owned()));
            } else {
                arguments.words.push(word);
            }
        }
        arguments
    }

    /// Whether everything was read.
    pub fn is_finished(&self) -> bool {
        self.position == self.words.len()
    }

    /// Reads the next word if it's what's asked for.
    pub fn parsed<Value>(&mut self, parse: impl FnOnce(&str) -> Option<Value>) -> Option<Value> {
        let value = parse(&self.words.get(self.position)?.text)?;
        self.position += 1;
        Some(value)
    }

    pub fn word(&mut self) -> Option<String> {
        self.parsed(|word| Some(word.to_owned()))
    }

    /// Reads a length of time, as it was written.
    ///
    /// # Arguments
    ///
    /// * `is_relative` - Whether it may start with a plus or minus.
    pub fn duration(&mut self, is_relative: bool) -> Option<String> {
        self.parsed(|word| {
            let text = trim(word);
            let length = match text.strip_prefix(['+', '-']) {
                Some(length) if is_relative => length,
                _ => text,
            };
            let is_duration = is_permanent(text) || parse_duration(length).is_some();
            is_duration.then(|| word.to_owned())
        })
    }

    pub fn number(&mut self) -> Option<f64> {
        self.parsed(repaint_text::parse_number)
    }

    /// Reads the ID of an infraction, note or something else that's counted.
    pub fn record_id(&mut self) -> Option<i32> {
        self.parsed(repaint_database::parse_record_id)
    }

    pub fn boolean(&mut self) -> Option<bool> {
        self.parsed(|word| match word.to_lowercase().as_str() {
            "true" | "yes" | "y" | "on" | "enable" | "enabled" | "positive" => Some(true),
            "false" | "no" | "n" | "off" | "disable" | "disabled" | "negative" => Some(false),
            _ => None,
        })
    }

    /// Reads everything that's left, with the spaces as they were typed.
    pub fn rest(&mut self) -> Option<String> {
        let (first, others) = self.words[self.position..].split_first()?;
        let mut text = first.text.clone();
        for word in others {
            text.extend(std::iter::repeat_n(' ', word.spaces));
            text.push_str(&word.text);
        }
        self.position = self.words.len();
        Some(text)
    }

    /// Reads a member, or gets the one to use when none is given. None also means that they
    /// aren't in the server.
    pub async fn member(
        &mut self,
        discord: &Discord,
        otherwise: Option<UserId>,
    ) -> Result<Option<Arc<Member>>, Failure> {
        match self.parsed(parse_user_id).or(otherwise) {
            Some(id) => Ok(discord.member(self.guild_id, id).await?),
            None => Ok(None),
        }
    }

    pub async fn user(&mut self, discord: &Discord) -> Result<Option<Arc<User>>, Failure> {
        match self.parsed(parse_user_id) {
            Some(id) => Ok(discord.user(id).await?),
            None => Ok(None),
        }
    }

    /// Reads a member, or else a user who isn't in the server.
    pub async fn person(
        &mut self,
        discord: &Discord,
        otherwise: Option<UserId>,
    ) -> Result<Option<Person>, Failure> {
        let Some(id) = self.parsed(parse_user_id).or(otherwise) else {
            return Ok(None);
        };
        if let Some(member) = discord.member(self.guild_id, id).await? {
            return Ok(Some(Person::Member(member)));
        }
        Ok(discord.user(id).await?.map(Person::User))
    }

    /// Reads one of the server's channels.
    pub async fn channel(&mut self, discord: &Discord) -> Result<Option<Arc<Channel>>, Failure> {
        match self.parsed(parse_channel_id) {
            Some(id) => Ok(discord.channel(self.guild_id, id).await?),
            None => Ok(None),
        }
    }

    /// Whether a flag without a value is there.
    pub fn has(&self, keys: &[&str]) -> bool {
        self.switches.iter().any(|key| keys.contains(&key.as_str()))
    }

    /// Gets a flag's values, first those of its first name.
    pub fn values(&self, keys: &[&str]) -> Vec<&str> {
        let of = |key| self.values.iter().filter(move |(name, _)| name == key);
        keys.iter()
            .flat_map(|key| of(*key))
            .map(|(_, value)| value.as_str())
            .collect()
    }

    pub fn value(&self, keys: &[&str]) -> Option<&str> {
        self.values(keys).last().copied()
    }
}

/// Reads a user's mention or ID.
pub fn parse_user_id(text: &str) -> Option<UserId> {
    let mention = text
        .strip_prefix("<@")
        .and_then(|text| text.strip_suffix('>'));
    parse_id(mention.map_or(text, |text| text.strip_prefix('!').unwrap_or(text)))
}

/// Reads a channel's mention or ID.
pub fn parse_channel_id(text: &str) -> Option<ChannelId> {
    let mention = text
        .strip_prefix("<#")
        .and_then(|text| text.strip_suffix('>'));
    parse_id(mention.unwrap_or(text))
}

/// Reads a role's mention or ID.
pub fn parse_role_id(text: &str) -> Option<RoleId> {
    let mention = text
        .strip_prefix("<@&")
        .and_then(|text| text.strip_suffix('>'));
    parse_id(mention.unwrap_or(text))
}

fn parse_id<Kind>(text: &str) -> Option<Id<Kind>> {
    let is_id = (17..=20).contains(&text.len()) && text.bytes().all(|byte| byte.is_ascii_digit());
    text.parse().ok().filter(|_| is_id)
}

fn split(text: &str) -> Vec<Word> {
    let mut words = Vec::new();
    let mut spaces = 0;
    // What's between two spaces is empty, and counts toward the next word.
    for (index, part) in text.split(' ').enumerate() {
        spaces += usize::from(index > 0);
        if !part.is_empty() {
            words.push(Word {
                spaces: std::mem::take(&mut spaces),
                text: part.to_owned(),
            });
        }
    }
    words
}

/// Joins flags with the values that follow them, so `--reason spam` reads like `--reason=spam`.
fn join_values(words: Vec<Word>, flags: &[Flag]) -> Vec<Word> {
    let mut joined = Vec::with_capacity(words.len());
    let mut words = words.into_iter().peekable();
    let is_flag = |word: &Word| {
        switch(&word.text, flags).is_some()
            || with_value(&word.text, flags).is_some()
            || value_key(&word.text, flags).is_some()
    };

    while let Some(word) = words.next() {
        let Some(flag) = value_key(&word.text, flags) else {
            joined.push(word);
            continue;
        };
        let fits = |next: &Word| !is_flag(next) && flag.accepts.is_none_or(|fits| fits(&next.text));

        let mut taken = 0;
        while let Some(value) = words.next_if(|next| fits(next)) {
            joined.push(Word {
                spaces: if taken == 0 {
                    word.spaces
                } else {
                    value.spaces
                },
                text: format!("{}={}", word.text, value.text),
            });
            taken += 1;
            if flag.accepts.is_none() {
                break;
            }
        }
        if taken == 0 {
            joined.push(word);
        }
    }
    joined
}

/// Takes the dashes off a flag.
fn without_prefix(word: &str) -> Option<&str> {
    PREFIXES.iter().find_map(|prefix| word.strip_prefix(prefix))
}

fn find<'a>(key: &str, flags: &'a [Flag<'a>], takes_value: bool) -> Option<&'a Flag<'a>> {
    flags
        .iter()
        .find(|flag| flag.takes_value == takes_value && flag.keys.contains(&key))
}

/// Reads a flag that's there or not.
fn switch<'a>(word: &'a str, flags: &[Flag]) -> Option<&'a str> {
    without_prefix(word).filter(|key| find(key, flags, false).is_some())
}

/// Reads a flag whose value should follow.
fn value_key<'a>(word: &str, flags: &'a [Flag<'a>]) -> Option<&'a Flag<'a>> {
    find(without_prefix(word)?, flags, true)
}

/// Reads a flag and its value from one word.
fn with_value<'a>(word: &'a str, flags: &[Flag]) -> Option<(&'a str, &'a str)> {
    let text = without_prefix(word)?;
    let after_first = text.chars().next()?.len_utf8();

    for separator in SEPARATORS {
        let Some(index) = text[after_first..].find(separator) else {
            continue;
        };
        let (key, value) = text.split_at(after_first + index);
        let value = &value[separator.len_utf8()..];
        // A separator at the end makes it a normal word, whatever other separators there are.
        let is_known = !value.is_empty() && find(key, flags, true).is_some();
        return is_known.then_some((key, value));
    }
    None
}
