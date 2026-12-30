use repaint_pattern::disguises::Disguises;
use serde::Deserialize;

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
