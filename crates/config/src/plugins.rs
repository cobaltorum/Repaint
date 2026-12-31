//! Other bots and apps that send Repaint signals.

use crate::actions::{at, is_unique_by};
use crate::detection::{kind_name, lifetime};
use crate::rules::{Issues, Rule, int, list, number, settings, text};
use crate::tiers::Limit;

/// What an app is called. A server's own ones start with `own.`.
pub(crate) fn app_id() -> Rule {
    text()
        .pattern(r"^(?:own\.)?[a-z][a-z0-9_]{1,31}$")
        .or("Use up to 32 lowercase letters, digits, or _, with own. before a server's own app.")
        .refine(
            |id| id != "repaint" && id != "own",
            "That name is Repaint's.",
        )
}

settings! {
    /// The apps a server connected.
    pub struct Plugins {
        /// How long an app can be quiet before new cases note that it wasn't checked.
        pub quiet_after_minutes: i64 = int().between(5, 1_440).default(15),

        /// Those past the plan's limit are kept, but paused.
        pub apps: Vec<PluginApp> = list(PluginApp::rule())
            .at_most(Limit::PluginApps.ceiling() as usize)
            .refine(|apps| is_unique_by(apps, "id"), "Connect each app once.")
            .or_empty(),
    }

    pub struct PluginApp {
        pub id: String = app_id(),
        /// The name of a server's own app. Others are named by whoever runs Repaint.
        pub name: Option<String> = text().trim().at_least(1).at_most(40).or_null(),
        /// The kinds of its signals that count. Being listed turns one on.
        pub kinds: Vec<PluginKind> = list(PluginKind::rule())
            .at_most(30)
            .refine(|kinds| is_unique_by(kinds, "kind"), "Turn each kind on once.")
            .or_empty(),
    }
    check check_app;

    pub struct PluginKind {
        /// The app's ID, a dot and a name.
        pub kind: String = kind_name(),
        /// The name moderators see, as it was when the kind was turned on.
        pub label: String = text().trim().at_least(1).at_most(60),
        /// What one signal adds to a score.
        pub weight: i64 = int().between(0, 1_000),
        /// The lowest confidence at which a signal counts.
        pub min_confidence: f64 = number().between(0, 1).default(0),
        pub expires_after: String = lifetime().default("14d"),
    }
}

/// Whether a kind is one an app can send.
pub fn is_kind_of(app_id: &str, kind: &str) -> bool {
    let name = kind
        .strip_prefix(app_id)
        .and_then(|rest| rest.strip_prefix('.'));
    name.is_some_and(|name| {
        (1..=40).contains(&name.len())
            && name
                .bytes()
                .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'_')
    })
}

fn check_app(app: &PluginApp, issues: &mut Issues) {
    if app.id.starts_with("own.") != app.name.is_some() {
        issues.add(at!["name"], "Name a server's own app, and no other.");
    }
    for (index, kind) in app.kinds.iter().enumerate() {
        if !is_kind_of(&app.id, &kind.kind) {
            issues.add(
                at!["kinds", index, "kind"],
                "A kind belongs to the app it's listed under.",
            );
        }
    }
}
