//! How commands are used, which of the built-in ones are on, and the server's own.

use std::collections::{HashMap, HashSet};
use std::sync::LazyLock;

use indexmap::IndexMap;
use repaint_text::length;
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::{Value, json};

use crate::actions::{at, deletion_delay};
use crate::custom_commands::{
    CustomCommand, Punishing, Table, check_tables, max_commands, punishing_command,
};
use crate::guild::Guild;
use crate::rules::{Issues, Rule, boolean, list, record, settings, switch, text};
use crate::tiers::Limit;

/// A feature that some built-in commands only work with.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Feature {
    BanRequests,
    MessageReports,
    QuickActions,
}

/// Whose right-click menu a command is in.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Menu {
    Message,
    User,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BuiltInCommand {
    pub name: &'static str,
    /// What else it can be called in messages, unless the server overrides it.
    pub aliases: &'static [&'static str],
    /// Whether servers have to turn it on first.
    pub is_off_by_default: bool,
    /// Whether it punishes members or manages their infractions.
    pub is_punishment: bool,
    /// What has to be on for the command to exist.
    pub feature: Option<Feature>,
    /// Commands that are typed have none.
    pub menu: Option<Menu>,
}

impl BuiltInCommand {
    const fn new(name: &'static str, aliases: &'static [&'static str]) -> Self {
        Self {
            name,
            aliases,
            is_off_by_default: false,
            is_punishment: false,
            feature: None,
            menu: None,
        }
    }

    const fn off_by_default(mut self) -> Self {
        self.is_off_by_default = true;
        self
    }

    const fn punishment(mut self) -> Self {
        self.is_punishment = true;
        self
    }

    const fn with(mut self, feature: Feature) -> Self {
        self.feature = Some(feature);
        self
    }

    const fn on(mut self, menu: Menu) -> Self {
        self.menu = Some(menu);
        self
    }
}

const fn command(name: &'static str, aliases: &'static [&'static str]) -> BuiltInCommand {
    BuiltInCommand::new(name, aliases)
}

pub const BUILT_IN_COMMANDS: &[BuiltInCommand] = &[
    command("ban", &["b", "banish"]).punishment(),
    command("clear-infractions", &["clear-cases", "clear-warns", "ci"]).punishment(),
    command("clear-reports", &[]).with(Feature::MessageReports),
    command("clear-ban-requests", &[]).with(Feature::BanRequests),
    command(
        "delete-infraction",
        &[
            "delete-case",
            "remove-infraction",
            "remove-case",
            "del-infraction",
            "del-case",
            "di",
        ],
    )
    .punishment(),
    command("evidence", &["proof"]).punishment(),
    command("help", &[]),
    command("highlights", &[]),
    command(
        "inspect-infraction",
        &[
            "infraction",
            "case",
            "inspect-case",
            "view-infraction",
            "infraction-info",
            "ii",
        ],
    )
    .punishment(),
    command("kick", &["k", "boot"]).punishment(),
    command(
        "list-infractions",
        &[
            "list-warnings",
            "infractions",
            "warnings",
            "warns",
            "cases",
            "case-history",
        ],
    )
    .punishment(),
    command("mute", &["timeout", "t"]).punishment(),
    command("ping", &[]),
    command("purge", &[]),
    command("quick", &[]).with(Feature::QuickActions),
    command("Report Message", &[])
        .with(Feature::MessageReports)
        .on(Menu::Message),
    command("reports", &[]).with(Feature::MessageReports),
    command("request", &[]).with(Feature::BanRequests),
    command("search-messages", &["search", "find-messages"]),
    command("unban", &["ub", "unbanish"]).punishment(),
    command("unmute", &["untimeout", "um", "ut"]).punishment(),
    command(
        "update-infraction-expiration",
        &[
            "infraction-expiration",
            "update-case-expiration",
            "case-expiration",
            "expiration",
            "update-expiration",
            "ue",
        ],
    )
    .punishment(),
    command(
        "update-infraction-reason",
        &[
            "infraction-reason",
            "update-case-reason",
            "case-reason",
            "reason",
            "ur",
        ],
    )
    .punishment(),
    command("warn", &["w"]).punishment(),
    command("massban", &[]).punishment(),
    command("masskick", &[]).punishment(),
    command("massmute", &[]).punishment(),
    command("masswarn", &[]).punishment(),
    command("massunban", &[]).punishment(),
    command("massunmute", &[]).punishment(),
    command("slowmode", &["sm"]),
    command("lock", &[]),
    command("unlock", &[]),
    command("lockdown", &[]),
    command("note", &["notes"]),
    command("nickname", &["nick"]),
    command("avatar", &["av"]),
    command("userinfo", &["whois", "ui"]),
    command("Punish Author", &[]).punishment().on(Menu::Message),
    command("Purge From Here", &[])
        .off_by_default()
        .on(Menu::Message),
    command("Purge User From Here", &[])
        .off_by_default()
        .on(Menu::Message),
    command("Add as Evidence", &[])
        .punishment()
        .on(Menu::Message),
    command("Punish", &[]).punishment().on(Menu::User),
    command("View Infractions", &[]).punishment().on(Menu::User),
    command("User Info", &[]).off_by_default().on(Menu::User),
    command("Add Note", &[]).off_by_default().on(Menu::User),
    command("Request Ban", &[])
        .off_by_default()
        .with(Feature::BanRequests)
        .on(Menu::User),
];

/// Finds a built-in command by its name.
pub fn built_in_command(name: &str) -> Option<&'static BuiltInCommand> {
    BUILT_IN_COMMANDS
        .iter()
        .find(|command| command.name == name)
}

/// The built-in command that each name and alias belongs to.
static OWNERS: LazyLock<HashMap<&str, &str>> = LazyLock::new(|| {
    BUILT_IN_COMMANDS
        .iter()
        .flat_map(|command| {
            let names = [command.name].into_iter().chain(command.aliases.to_vec());
            names.map(|name| (name, command.name))
        })
        .collect()
});

settings! {
    pub struct Commands {
        /// What a message starts with to be a command.
        pub prefixes: Vec<String> =
            list(text().trim().at_least(1).or("Prefixes cannot be empty.")).default(["!"]),
        /// Whether mentioning Repaint isn't a prefix too.
        pub disable_mention_prefix: bool = switch(false),
        /// Whether replies are private unless a command's override says otherwise.
        pub ephemeral: bool = switch(false),
        pub custom: Vec<CustomCommand> =
            list(CustomCommand::rule()).at_most(max_commands()).or_empty(),
        pub tables: Vec<Table> = list(Table::rule())
            .at_most(Limit::CustomCommandTables.ceiling() as usize)
            .or_empty(),
        /// What's different about single commands, by their names.
        pub overrides: IndexMap<String, CommandOverride> =
            record(command_name(), CommandOverride::rule()).default(json!({})),
    }
    check check_prefixes;
    check check_custom;
    check check_aliases;

    pub struct CommandOverride {
        /// Whether the command is on. Without it, the command's own default counts.
        #[serde(skip_serializing_if = "Option::is_none")]
        pub enabled: Option<bool> = boolean().optional(),
        #[serde(skip_serializing_if = "Option::is_none")]
        pub ephemeral: Option<bool> = boolean().optional(),
        /// How long until the message that ran it is deleted. `Some(None)` keeps the message.
        #[serde(default, deserialize_with = "present", skip_serializing_if = "Option::is_none")]
        pub delete_input_after: Option<Option<i64>> = deletion_delay().nullable().optional(),
        /// How long until its reply is deleted.
        #[serde(default, deserialize_with = "present", skip_serializing_if = "Option::is_none")]
        pub delete_output_after: Option<Option<i64>> = deletion_delay().nullable().optional(),
        /// What it can be called in messages, instead of its usual aliases.
        #[serde(skip_serializing_if = "Option::is_none")]
        pub aliases: Option<Vec<String>> = list(message_name()).at_most(25).optional(),
    }
    check check_own_aliases;
}

/// Tells null apart from a field that's missing.
fn present<'de, D: Deserializer<'de>>(input: D) -> Result<Option<Option<i64>>, D::Error> {
    Option::deserialize(input).map(Some)
}

impl Commands {
    pub(crate) fn rule_with_old() -> Rule {
        <Self as crate::rules::Settings>::rule().before(convert_punishments)
    }
}

/// A name that can be typed in a message.
fn message_name() -> Rule {
    text()
        .trim()
        .at_least(1)
        .at_most(32)
        .pattern(r"^[a-z0-9]+(?:-[a-z0-9]+)*$")
        .or("Message command names may only contain lowercase letters, numbers, and separating dashes.")
}

/// A name that overrides are saved under. Commands in menus have capital letters and spaces.
fn command_name() -> Rule {
    text().trim().refine(
        |name| {
            let name = name.as_str().unwrap_or_default();
            let is_word = |word: &str| {
                let mut bytes = word.bytes();
                !word.is_empty()
                    && bytes.all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit())
            };
            built_in_command(name).is_some_and(|command| command.menu.is_some())
                || (length(name) <= 32 && name.split('-').all(is_word))
        },
        "Unknown command name.",
    )
}

/// Turns the punishment commands from before custom commands into custom ones, so that settings
/// saved back then still work.
fn convert_punishments(value: Value) -> Value {
    let Value::Object(mut settings) = value else {
        return value;
    };
    let Some(punishments) = settings.shift_remove("punishments") else {
        return settings.into();
    };
    let Value::Array(punishments) = punishments else {
        return settings.into();
    };

    let mut custom = match settings.shift_remove("custom") {
        Some(Value::Array(custom)) => custom,
        _ => Vec::new(),
    };
    custom.extend(punishments.iter().filter_map(|old| {
        let text = |field: &str| old.get(field).and_then(Value::as_str);
        Some(punishing_command(&Punishing {
            name: text("name")?,
            action: old.get("action").unwrap_or(&Value::Null),
            description: text("description"),
            fixed: Some((
                text("reason").unwrap_or_default(),
                text("duration").unwrap_or_default(),
            )),
        }))
    }));
    settings.insert("custom".to_owned(), custom.into());
    settings.into()
}

fn check_own_aliases(settings: &CommandOverride, issues: &mut Issues) {
    let mut aliases = HashSet::new();
    for (index, alias) in settings.aliases.iter().flatten().enumerate() {
        if !aliases.insert(alias) {
            issues.add(
                at!["aliases", index],
                format!("Duplicate message command alias \"{alias}\"."),
            );
        }
    }
}

fn check_prefixes(commands: &Commands, issues: &mut Issues) {
    let mut prefixes = HashSet::new();
    for (index, prefix) in commands.prefixes.iter().enumerate() {
        if !prefixes.insert(prefix) {
            issues.add(
                at!["prefixes", index],
                format!("Duplicate message command prefix \"{prefix}\"."),
            );
        }
    }
}

/// Checks that custom commands use tables that exist and names that are free.
fn check_custom(commands: &Commands, issues: &mut Issues) {
    check_tables(&commands.custom, &commands.tables, issues);

    let mut owners: HashMap<&str, &str> = HashMap::new();
    for (index, command) in commands.custom.iter().enumerate() {
        let aliases = command.aliases.iter().enumerate();
        let aliases = aliases
            .map(|(position, alias)| (alias, at!["custom", index, "aliases", position].to_vec()));
        let name = (&command.name, at!["custom", index, "name"].to_vec());

        for (name, path) in [name].into_iter().chain(aliases) {
            let owner = owners.insert(name, &command.name);
            if let Some(owner) = OWNERS.get(name.as_str()) {
                issues.add(
                    path,
                    format!("\"{name}\" is already used by the built-in \"{owner}\" command."),
                );
            } else if owner == Some(&command.name) {
                issues.add(path, format!("\"{name}\" is listed twice."));
            } else if let Some(owner) = owner {
                issues.add(
                    path,
                    format!("\"{name}\" is already used by the \"{owner}\" command."),
                );
            }
        }
    }
}

/// Checks that the aliases in overrides are free.
fn check_aliases(commands: &Commands, issues: &mut Issues) {
    let custom = commands.custom.iter();
    let names: HashSet<&str> = commands
        .overrides
        .keys()
        .chain(custom.clone().map(|command| &command.name))
        .map(String::as_str)
        .collect();
    let mut owners: HashMap<&str, &str> = custom
        .flat_map(|command| {
            let aliases = command.aliases.iter();
            aliases.map(|alias| (alias.as_str(), command.name.as_str()))
        })
        .collect();

    for (name, settings) in &commands.overrides {
        for (index, alias) in settings.aliases.iter().flatten().enumerate() {
            let owner = owners.insert(alias, name);
            let built_in = OWNERS.get(alias.as_str()).filter(|owner| *owner != name);
            let message = if let Some(built_in) = built_in {
                format!(
                    "Message command alias \"{alias}\" is reserved by built-in command \"{built_in}\"."
                )
            } else if let Some(owner) = owner {
                format!("Message command alias \"{alias}\" is already assigned to \"{owner}\".")
            } else if alias == name || names.contains(alias.as_str()) {
                format!("Message command alias \"{alias}\" conflicts with a command name.")
            } else {
                continue;
            };
            issues.add(at!["overrides", name.as_str(), "aliases", index], message);
        }
    }
}

impl Guild {
    pub fn is_feature_on(&self, feature: Feature) -> bool {
        match feature {
            Feature::BanRequests => self.ban_requests.enabled,
            Feature::MessageReports => self.message_reports.enabled,
            Feature::QuickActions => {
                self.quick_actions.mutes.enabled || self.quick_actions.purges.enabled
            }
        }
    }

    /// Whether a command is on, and so registered in the server.
    pub fn is_command_on(&self, name: &str) -> bool {
        let command = built_in_command(name);
        let feature = command.and_then(|command| command.feature);
        if feature.is_some_and(|feature| !self.is_feature_on(feature)) {
            return false;
        }
        let settings = self.commands.overrides.get(name);
        settings
            .and_then(|settings| settings.enabled)
            .unwrap_or(!command.is_some_and(|command| command.is_off_by_default))
    }
}
