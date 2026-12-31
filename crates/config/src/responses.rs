//! The messages a server changed.

use std::collections::HashSet;

use repaint_responses::{Object, definition, is_user_response};

use crate::actions::{at, template};
use crate::rules::{Issues, int, list, settings, switch, test, text};

settings! {
    pub struct Responses {
        /// How long until error messages are deleted.
        pub error_delete_after_ms: Option<i64> = int().positive().most(20_000.0).or_null(),
        pub overrides: Vec<ResponseOverride> = list(ResponseOverride::rule()).or_empty(),
    }
    check check_overrides;

    pub struct ResponseOverride {
        pub key: String = test(
            |key| {
                key.and_then(|key| key.as_str())
                    .is_some_and(|key| definition(key).is_some() && !is_user_response(key))
            },
            "Unknown or non-guild response key.",
        ),
        /// Whether the message is sent at all.
        pub enabled: bool = switch(true),
        pub template: Object = template(),
        /// The message's own files that the server took out.
        #[serde(skip_serializing_if = "Option::is_none")]
        pub removed_attachments: Option<Vec<String>> =
            list(text().at_least(1).at_most(64)).at_most(16).optional(),
    }
}

fn check_overrides(responses: &Responses, issues: &mut Issues) {
    let mut keys = HashSet::new();
    for (index, response) in responses.overrides.iter().enumerate() {
        let key = &response.key;
        let attachments = definition(key).map(|definition| &definition.attachments);
        let removed = response.removed_attachments.iter().flatten().enumerate();
        for (attachment_index, name) in removed {
            if !attachments.is_some_and(|attachments| attachments.contains_key(name)) {
                issues.add(
                    at!["overrides", index, "removed_attachments", attachment_index],
                    format!("Response \"{key}\" has no built-in attachment \"{name}\"."),
                );
            }
        }
        if !keys.insert(key) {
            issues.add(
                at!["overrides", index, "key"],
                format!("Duplicate response override \"{key}\"."),
            );
        }
    }
}
