//! Holds settings to what a server's plan allows when they're saved.

use std::collections::HashMap;

use crate::Guild;
use crate::actions::at;
use crate::rules::{Issue, PathPart};
use crate::tiers::{Limit, ServerLimits};

/// Something in the settings that a plan limits.
struct Limited<'g> {
    limit: Limit,
    path: Vec<PathPart>,
    /// How much of it there is.
    value: i64,
    /// Tells apart what one limit applies to, such as each table's entries.
    name: &'g str,
}

impl Guild {
    /// Finds what goes over the server's limits. What was already `saved` can stay when a plan
    /// ends, as long as it doesn't grow.
    pub fn over_limits(&self, limits: &ServerLimits, saved: Option<&Self>) -> Vec<Issue> {
        let saved: HashMap<(Limit, &str), i64> = saved
            .into_iter()
            .flat_map(Self::limited)
            .map(|found| ((found.limit, found.name), found.value))
            .collect();

        self.limited()
            .into_iter()
            .filter(|found| {
                let before = saved.get(&(found.limit, found.name));
                found.value > limits.get(found.limit).max(before.copied().unwrap_or(0))
            })
            .map(|found| Issue::new(found.path, found.limit.message(limits.get(found.limit))))
            .collect()
    }

    fn limited(&self) -> Vec<Limited<'_>> {
        use Limit::*;

        let one = |limit, path: &[PathPart], value| Limited {
            limit,
            path: path.to_vec(),
            value,
            name: "",
        };
        let list = |limit, path: &[PathPart], length: usize| one(limit, path, length as i64);
        let (automod, detection) = (&self.automod, &self.detection);
        let signals = &detection.content_analysis.custom_signals;
        let commands = &self.commands;

        let mut limited = vec![
            list(AutomodRules, &at!["automod", "rules"], automod.rules.len()),
            list(
                AutomodNameRules,
                &at!["automod", "name_rules"],
                automod.name_rules.len(),
            ),
            list(
                AutomodMessages,
                &at!["automod", "messages"],
                automod.messages.len(),
            ),
            list(
                DetectionFlows,
                &at!["detection", "flows"],
                detection.flows.len(),
            ),
            list(
                PluginApps,
                &at!["detection", "plugins", "apps"],
                detection.plugins.apps.len(),
            ),
            list(
                CustomSignals,
                &at!["detection", "content_analysis", "custom_signals"],
                signals.len(),
            ),
            list(
                CustomCommands,
                &at!["commands", "custom"],
                commands.custom.len(),
            ),
            list(
                CustomCommandTables,
                &at!["commands", "tables"],
                commands.tables.len(),
            ),
        ];
        let tables = commands.tables.iter().enumerate();
        limited.extend(tables.map(|(index, table)| Limited {
            limit: CustomCommandTableEntries,
            path: at!["commands", "tables", index, "entries"].into(),
            value: table.entries.len() as i64,
            name: &table.name,
        }));
        limited.extend([
            one(
                QuickActionsPerMember,
                &at!["quick_actions", "max_actions_per_user"],
                self.quick_actions.max_actions_per_user,
            ),
            one(
                HighlightPatterns,
                &at!["highlights", "max_patterns"],
                self.highlights.max_patterns,
            ),
            one(
                TranscriptRetentionDays,
                &at!["transcripts", "retention_days"],
                // Taking the number away counts as asking for more than any plan has.
                self.transcripts.retention_days.unwrap_or(i64::MAX),
            ),
        ]);
        limited
    }
}
