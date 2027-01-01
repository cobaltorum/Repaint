use ahash::AHashSet;
use repaint_text::{
    automod::{WorkBudget, WorkLimit},
    disguises::{Disguises, Reading, readings},
};
use serde::Deserialize;
use unicode_normalization::UnicodeNormalization;
use url::Url;

/// Compact Discord message data required by every supported automod trigger.
pub struct AutomodMessageInput {
    /// Message content supplied by Discord.
    pub content: String,

    /// Message author's Discord ID.
    pub author_id: String,

    /// Guild in which the message was created.
    pub guild_id: String,

    /// Channel in which the message was created.
    pub channel_id: String,

    /// Parent channel or category, when one exists.
    pub parent_channel_id: Option<String>,

    /// Guild roles held by the message author.
    pub role_ids: Vec<String>,

    /// Whether the author has Discord's Administrator permission.
    pub administrator: bool,

    /// Whether the author is a bot user.
    pub author_bot: bool,

    /// Whether a webhook authored the message.
    pub webhook: bool,

    /// Number of unique user mentions parsed by Discord.
    pub mention_count: u32,

    /// Number of role mentions parsed by Discord.
    pub role_mention_count: u32,

    /// Whether the message mentions everyone or here.
    pub mention_everyone: bool,

    /// Number of attached files.
    pub attachment_count: u32,

    /// Number of embeds carried by the message.
    pub embed_count: u32,

    /// Unix time in milliseconds used by cooldowns and sliding windows.
    pub timestamp: f64,

    /// Edits inspect current content without inserting another event into spam windows.
    pub is_edit: bool,
}

/// Lazily computed views of one message shared by all configured triggers.
pub struct MessageContext<'a> {
    pub message: &'a AutomodMessageInput,
    content_variants: [Option<String>; 4],
    disguise_readings: Vec<(ViewKey, Vec<Reading>)>,
    links: Option<LinkData>,
    repeated_mention_count: Option<u32>,
    character_count: Option<usize>,
    letter_counts: Option<(usize, usize)>,
}

/// The casing, normalization, and disguises one set of readings was made with.
#[derive(Clone, Copy, Eq, PartialEq)]
pub struct ViewKey {
    /// Whether letter casing is preserved.
    pub case_sensitive: bool,

    /// Whether the content is NFKC normalized.
    pub normalize: bool,

    /// The disguises read through.
    pub disguises: Disguises,
}

/// One unique URL extracted from message content.
pub struct Link {
    /// Canonical URL including its scheme.
    pub href: String,

    /// Lowercase host without a leading `www.` label.
    pub host: String,
}

/// Cached URL extraction result for one message.
pub struct LinkData {
    /// Unique links in source order.
    pub values: Vec<Link>,

    /// Whether non-link text remains in the message.
    pub has_text: bool,
}

/// Where a casing and normalization variant of the content is kept.
fn variant_index(case_sensitive: bool, normalize: bool) -> usize {
    (usize::from(normalize) << 1) | usize::from(!case_sensitive)
}

impl<'a> MessageContext<'a> {
    /// Creates an empty lazy context around one message.
    pub fn new(message: &'a AutomodMessageInput) -> Self {
        Self {
            message,
            content_variants: [None, None, None, None],
            disguise_readings: Vec::new(),
            links: None,
            repeated_mention_count: None,
            character_count: None,
            letter_counts: None,
        }
    }

    /// Returns the requested casing and Unicode-normalization variant.
    ///
    /// ASCII content avoids normalization. Normalized lowercase views reuse the normalized
    /// case-preserving view instead of running NFKC again for another matcher group.
    pub fn content(&mut self, case_sensitive: bool, normalize: bool) -> &str {
        let index = variant_index(case_sensitive, normalize);
        if index == 0
            || (self.message.content.is_ascii()
                && (case_sensitive
                    || !self
                        .message
                        .content
                        .bytes()
                        .any(|byte| byte.is_ascii_uppercase())))
        {
            return &self.message.content;
        }

        if self.content_variants[index].is_none() {
            let mut content = if normalize && !case_sensitive {
                self.content(true, true).to_owned()
            } else if normalize {
                self.message.content.nfkc().collect::<String>()
            } else {
                self.message.content.clone()
            };

            if !case_sensitive {
                if content.is_ascii() {
                    content.make_ascii_lowercase();
                } else {
                    content = content.to_lowercase();
                }
            }

            self.content_variants[index] = Some(content);
        }

        self.content_variants[index]
            .as_deref()
            .unwrap_or(&self.message.content)
    }

    /// Returns the content as `content` does, beside its other readings through disguises. Each
    /// set of readings is made once for every trigger that asks for it, and none are made when
    /// no disguise is on. Making them is charged by their length, and once nothing is left no
    /// more are made.
    pub fn views(
        &mut self,
        key: ViewKey,
        budget: &mut WorkBudget,
    ) -> (&str, Result<&[Reading], WorkLimit>) {
        let position = self
            .disguise_readings
            .iter()
            .position(|(cached, _)| *cached == key)
            .or_else(|| {
                if !key.disguises.any() {
                    self.disguise_readings.push((key, Vec::new()));
                } else if budget.remaining() > 0 {
                    let content = self.content(key.case_sensitive, key.normalize);
                    let read = readings(content, key.case_sensitive, key.disguises);
                    let length =
                        content.len() + read.iter().map(|read| read.text.len()).sum::<usize>();

                    // The last set made may go past the limit, by no more than its own length.
                    let _ = budget.spend(length.min(budget.remaining()));
                    self.disguise_readings.push((key, read));
                } else {
                    return None;
                }

                Some(self.disguise_readings.len() - 1)
            });

        // Makes sure the content's own variant exists before both are borrowed.
        self.content(key.case_sensitive, key.normalize);
        let index = variant_index(key.case_sensitive, key.normalize);
        let content = self.content_variants[index]
            .as_deref()
            .unwrap_or(&self.message.content);

        let readings = position
            .map(|position| self.disguise_readings[position].1.as_slice())
            .ok_or(WorkLimit);

        (content, readings)
    }

    /// Extracts and caches links from the original message content.
    pub fn links(&mut self) -> &LinkData {
        self.links
            .get_or_insert_with(|| extract_links(&self.message.content))
    }

    /// Counts syntactically valid user mention occurrences, including duplicates.
    pub fn repeated_mention_count(&mut self) -> u32 {
        if let Some(count) = self.repeated_mention_count {
            return count;
        }

        let bytes = self.message.content.as_bytes();
        let mut count = 0;
        let mut index = 0;

        while index + 3 < bytes.len() {
            if bytes[index] != b'<' || bytes[index + 1] != b'@' {
                index += 1;
                continue;
            }

            let mut cursor = index + 2;
            if bytes[cursor] == b'!' {
                cursor += 1;
            }

            let digits_started = cursor;

            while cursor < bytes.len() && bytes[cursor].is_ascii_digit() {
                cursor += 1;
            }

            let digits = cursor - digits_started;

            if (17..=20).contains(&digits) && bytes.get(cursor) == Some(&b'>') {
                count += 1;
                index = cursor + 1;
            } else {
                index += 1;
            }
        }

        self.repeated_mention_count = Some(count);

        count
    }

    /// Counts Unicode scalar values in the original message content.
    pub fn character_count(&mut self) -> usize {
        if let Some(count) = self.character_count {
            return count;
        }

        let count = self.message.content.chars().count();
        self.character_count = Some(count);
        count
    }

    /// Counts alphabetic characters and the uppercase subset in one pass.
    pub fn letter_counts(&mut self) -> (usize, usize) {
        if let Some(counts) = self.letter_counts {
            return counts;
        }

        let mut letters = 0;
        let mut uppercase = 0;

        for character in self.message.content.chars() {
            if !character.is_alphabetic() {
                continue;
            }

            letters += 1;
            if character.is_uppercase() {
                uppercase += 1;
            }
        }

        let counts = (letters, uppercase);
        self.letter_counts = Some(counts);

        counts
    }
}

fn extract_links(content: &str) -> LinkData {
    let mut candidates = Vec::new();
    let mut token_start = None;

    for (index, character) in content.char_indices() {
        if character.is_whitespace() || matches!(character, '<' | '>' | '(' | ')') {
            if let Some(start) = token_start.take() {
                collect_link_candidates(content, start, index, &mut candidates);
            }
        } else if token_start.is_none() {
            token_start = Some(index);
        }
    }

    if let Some(start) = token_start {
        collect_link_candidates(content, start, content.len(), &mut candidates);
    }

    candidates.sort_unstable_by_key(|candidate| candidate.start);

    let mut values = Vec::new();
    let mut ranges = Vec::new();
    let mut hrefs = AHashSet::new();

    for candidate in candidates {
        let raw = content[candidate.start..candidate.end].trim_end_matches(is_trailing_punctuation);
        if raw.is_empty() {
            continue;
        }

        let value = if candidate.has_scheme || starts_with_http(raw) {
            raw.to_owned()
        } else {
            format!("https://{raw}")
        };
        let Ok(url) = Url::parse(&value) else {
            continue;
        };
        let Some(host) = url.host_str() else {
            continue;
        };

        let href = url.to_string();

        ranges.push((candidate.start, candidate.end));

        if hrefs.insert(href.clone()) {
            values.push(Link {
                href,
                host: host.trim_start_matches("www.").to_lowercase(),
            });
        }
    }

    LinkData {
        values,
        has_text: has_text_outside_ranges(content, &mut ranges),
    }
}

struct LinkCandidate {
    start: usize,
    end: usize,
    has_scheme: bool,
}

fn collect_link_candidates(
    content: &str,
    token_start: usize,
    token_end: usize,
    candidates: &mut Vec<LinkCandidate>,
) {
    let token = &content[token_start..token_end];

    for (offset, _) in token.char_indices() {
        let value = &token[offset..];
        if starts_with_http(value) {
            candidates.push(LinkCandidate {
                start: token_start + offset,
                end: token_end,
                has_scheme: true,
            });
            break;
        }
    }

    let mut run_start = None;

    for (offset, character) in token
        .char_indices()
        .chain(std::iter::once((token.len(), ' ')))
    {
        if character.is_alphanumeric() || character == '-' || character == '.' {
            run_start.get_or_insert(offset);
            continue;
        }

        if let Some(start) = run_start.take() {
            let run = &token[start..offset];
            if is_domain(run.trim_end_matches('.')) {
                let end = if character == '/' {
                    token.len()
                } else {
                    offset
                };
                candidates.push(LinkCandidate {
                    start: token_start + start,
                    end: token_start + end,
                    has_scheme: false,
                });
            }
        }
    }
}

fn is_domain(value: &str) -> bool {
    if value.len() > 253 {
        return false;
    }

    let mut labels = value.split('.').peekable();
    let mut count = 0;
    let mut final_label = None;

    while let Some(label) = labels.next() {
        if label.is_empty()
            || label.chars().count() > 63
            || !label.chars().next().is_some_and(char::is_alphanumeric)
            || !label.chars().next_back().is_some_and(char::is_alphanumeric)
        {
            return false;
        }

        count += 1;
        if labels.peek().is_none() {
            final_label = Some(label);
        }
    }

    count >= 2
        && final_label.is_some_and(|label| {
            label.chars().count() >= 2 && label.chars().all(char::is_alphabetic)
        })
}

fn has_text_outside_ranges(content: &str, ranges: &mut [(usize, usize)]) -> bool {
    ranges.sort_unstable_by_key(|range| range.0);
    let mut end = 0;

    for &(start, next_end) in ranges.iter() {
        if start > end && !content[end..start].trim().is_empty() {
            return true;
        }

        end = end.max(next_end);
    }

    !content[end..].trim().is_empty()
}

fn is_trailing_punctuation(character: char) -> bool {
    matches!(
        character,
        '.' | ',' | '!' | '?' | ';' | ':' | '\'' | '"' | ')' | ']' | '}'
    )
}

fn starts_with_http(value: &str) -> bool {
    value
        .get(..7)
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case("http://"))
        || value
            .get(..8)
            .is_some_and(|prefix| prefix.eq_ignore_ascii_case("https://"))
}

/// Serialized portion of a validated guild automod configuration.
#[derive(Deserialize)]
pub struct AutomodConfig {
    /// Whether inspection is enabled.
    pub enabled: bool,

    /// Configured rules in their original order.
    pub rules: Vec<RuleConfig>,
}

/// One validated automod rule received from Repaint.
#[derive(Deserialize)]
pub struct RuleConfig {
    /// Whether this rule participates in inspection.
    pub enabled: bool,

    /// Sort order relative to other enabled rules.
    pub priority: i64,

    /// Whether any or every configured trigger must match.
    #[serde(rename = "match")]
    pub match_mode: MatchMode,

    /// Whether later rules are skipped after this rule matches.
    pub stop_processing: bool,

    /// Whether webhook-authored messages are eligible.
    pub affects_webhooks: bool,

    /// Whether administrators are eligible.
    pub affects_administrators: bool,

    /// Per-author delay before this rule may execute again.
    pub cooldown_ms: f64,

    /// Channel, role, and user constraints.
    pub scope: ScopeConfig,

    /// Ordered triggers evaluated by the rule.
    pub triggers: Vec<TriggerConfig>,
}

/// Channel, role, and user constraints for one rule.
#[derive(Deserialize)]
pub struct ScopeConfig {
    /// Channels or parents in which the rule may run.
    pub include_channels: Vec<String>,

    /// Channels or parents which are exempt.
    pub exclude_channels: Vec<String>,

    /// Roles of which at least one must be held.
    pub include_roles: Vec<String>,

    /// Roles which exempt their members.
    pub exclude_roles: Vec<String>,

    /// Users to which the rule is restricted.
    pub include_users: Vec<String>,

    /// Users who are exempt from the rule.
    pub exclude_users: Vec<String>,
}

/// Determines whether any or every trigger must match.
#[derive(Clone, Copy, Deserialize)]
pub enum MatchMode {
    /// Execute when the first trigger matches.
    Any,

    /// Execute only when every trigger matches.
    All,
}

/// Determines how a configured word is compared with content.
#[derive(Clone, Copy, Deserialize, Eq, Hash, PartialEq)]
pub enum WordMatchMode {
    /// Match anywhere in the message.
    Contains,

    /// Match only when the complete message equals a configured value.
    Exact,

    /// Match only at Unicode-aware word boundaries.
    WholeWord,
}

/// Determines whether configured domains are accepted or rejected.
#[derive(Clone, Copy, Deserialize)]
pub enum LinkMode {
    /// Treat configured domains as an allowlist.
    Allow,

    /// Treat configured domains as a blocklist.
    Block,
}

/// Message content categories used by the content trigger.
#[derive(Clone, Copy, Deserialize, Eq, Hash, PartialEq)]
pub enum ContentKind {
    /// Non-link textual content.
    Text,

    /// URLs extracted from message content.
    Links,

    /// Discord message attachments.
    Attachments,

    /// Discord message embeds.
    Embeds,
}

/// Which disguises a text trigger sees through. Each is off unless the rule turns it on.
#[derive(Clone, Copy, Default, Deserialize)]
#[serde(default)]
pub struct DisguiseConfig {
    pub confusables: bool,
    pub hidden_characters: bool,
    pub leetspeak: bool,
    pub spaced_letters: bool,
}

impl From<DisguiseConfig> for Disguises {
    fn from(config: DisguiseConfig) -> Self {
        Self {
            confusables: config.confusables,
            hidden_characters: config.hidden_characters,
            leetspeak: config.leetspeak,
            spaced_letters: config.spaced_letters,
        }
    }
}

/// A validated trigger received from Repaint's configuration schema.
#[derive(Deserialize)]
#[serde(tag = "type")]
pub enum TriggerConfig {
    Words {
        words: Vec<String>,
        #[serde(rename = "match")]
        match_mode: WordMatchMode,
        case_sensitive: bool,
        normalize: bool,
        #[serde(flatten)]
        disguises: DisguiseConfig,
    },
    Regex {
        patterns: Vec<String>,
        case_sensitive: bool,
        normalize: bool,
        #[serde(flatten)]
        disguises: DisguiseConfig,
    },
    Links {
        mode: LinkMode,
        domains: Vec<String>,
        include_subdomains: bool,
    },
    Mentions {
        maximum: u32,
        count_roles: bool,
        count_everyone: bool,
        count_duplicates: bool,
    },
    MessageSpam {
        amount: usize,
        within_ms: f64,
    },
    DuplicateSpam {
        amount: usize,
        within_ms: f64,
        case_sensitive: bool,
    },
    AttachmentSpam {
        amount: usize,
        within_ms: f64,
    },
    Caps {
        percentage: f64,
        minimum_characters: usize,
    },
    MessageLength {
        maximum: usize,
    },
    Content {
        allow: Vec<ContentKind>,
    },
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn skips_irrelevant_unicode_prefixes() {
        let content = format!(".{} https://example.com/path", "Ｘ".repeat(1_000));
        let links = extract_links(&content);

        assert!(links.has_text);
        assert_eq!(links.values.len(), 1);
        assert_eq!(links.values[0].host, "example.com");
    }

    #[test]
    fn rejects_content_without_link_anchors() {
        let links = extract_links("ordinary text without links");

        assert!(links.has_text);
        assert!(links.values.is_empty());
    }

    #[test]
    fn parses_scheme_and_bare_links() {
        let links =
            extract_links("https://example.com/path, www.rust-lang.org and subdomain.example.net.");

        assert!(links.has_text);
        assert_eq!(links.values.len(), 3);
        assert_eq!(links.values[0].host, "example.com");
        assert_eq!(links.values[1].host, "rust-lang.org");
        assert_eq!(links.values[2].host, "subdomain.example.net");
    }

    #[test]
    fn identifies_link_only_content() {
        let links = extract_links("https://example.com/path");

        assert!(!links.has_text);
        assert_eq!(links.values.len(), 1);
    }
}
