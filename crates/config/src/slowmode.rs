//! Slowmode that Repaint raises by itself when channels get busy.

use std::collections::HashSet;

use crate::actions::at;
use crate::rules::{Issues, Rule, choices, ids, int, list, settings, text, variants};

/// The most channels one server can have watched.
pub const MAX_SLOWMODE_CHANNELS: usize = 100;

settings! {
    pub struct AdaptiveSlowmode {
        pub groups: Vec<SlowmodeGroup> = list(SlowmodeGroup::rule()).at_most(25).or_empty(),

        /// How long a channel must stay calm before each step down, in milliseconds.
        pub calm_period_ms: i64 = int().between(30_000, 1_800_000).default(120_000),
    }
    check check_groups;

    pub struct GroupChannels {
        /// Tells groups apart.
        pub name: String = text().trim().at_least(1).at_most(64),
        pub channels: Vec<String> = ids().at_least(1).at_most(MAX_SLOWMODE_CHANNELS),
    }

    pub struct AutomaticSlowmode {
        pub ..group: GroupChannels,
        /// The highest slowmode Repaint sets.
        pub maximum_slowmode_ms: i64 = slowmode().default(30_000),
        pub sensitivity: Sensitivity = Sensitivity::rule().default(Sensitivity::Normal),
        /// The fewest messages in 10 seconds that count as busy, however quiet the channel is.
        pub minimum_messages: i64 = int().between(3, 1_000).default(15),
    }

    pub struct ThresholdSlowmode {
        pub ..group: GroupChannels,
        /// When several match, the highest slowmode wins.
        pub triggers: Vec<SlowmodeTrigger> = list(SlowmodeTrigger::rule().refine_at(
            |trigger| trigger["authors"].as_f64() <= trigger["messages"].as_f64(),
            at!["authors"],
            "A rule can't need more people than messages.",
        ))
        .at_least(1)
        .at_most(10),
    }

    pub struct SlowmodeTrigger {
        pub messages: i64 = int().between(2, 10_000),
        /// How many different people they must come from. Only the latest 32 messages are looked
        /// at, so it can't be more than that.
        pub authors: i64 = int().between(1, 32).default(3),
        /// How far back messages are counted.
        pub window_ms: i64 = int()
            .between(1_000, 60_000)
            .refine(is_whole_seconds, "The window is counted in whole seconds.")
            .default(10_000),
        pub slowmode_ms: i64 = slowmode(),
    }
}

variants! {
    pub enum SlowmodeGroup {
        /// Compares each channel to its own normal pace.
        Automatic(AutomaticSlowmode),
        /// Follows the server's own rules.
        Thresholds(ThresholdSlowmode),
    }
}

choices! {
    /// How far above its normal pace a channel must go: 4 times, 3 times or twice.
    pub enum Sensitivity {
        Low,
        Normal,
        High,
    }
}

/// A slowmode Discord accepts.
fn slowmode() -> Rule {
    int()
        .between(1_000, 21_600_000)
        .refine(is_whole_seconds, "Slowmode is set in whole seconds.")
}

fn is_whole_seconds(value: &serde_json::Value) -> bool {
    value.as_f64().is_some_and(|value| value % 1_000.0 == 0.0)
}

impl SlowmodeGroup {
    pub fn channels(&self) -> &GroupChannels {
        match self {
            Self::Automatic(group) => &group.group,
            Self::Thresholds(group) => &group.group,
        }
    }
}

fn check_groups(settings: &AdaptiveSlowmode, issues: &mut Issues) {
    let mut seen = HashSet::new();
    for (index, group) in settings.groups.iter().enumerate() {
        for channel_id in &group.channels().channels {
            if !seen.insert(channel_id) {
                issues.add(
                    at!["groups", index, "channels"],
                    "A channel can only be in one adaptive slowmode group.",
                );
            }
        }
    }
    if seen.len() > MAX_SLOWMODE_CHANNELS {
        issues.add(
            at!["groups"],
            format!("Adaptive slowmode can watch up to {MAX_SLOWMODE_CHANNELS} channels."),
        );
    }
}
