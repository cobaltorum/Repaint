//! Other bots and apps that send Repaint signals.

use crate::rules::{Rule, text};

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
