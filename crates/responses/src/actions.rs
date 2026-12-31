use serde::Serialize;

/// Something a button or dropdown option can do.
///
/// A template marks a button or option with `$action`, and with `$target` when the action works on
/// something specific. Rendering turns these into a custom ID. Actions only depend on that ID and
/// on who clicked, so any message can use them.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Action {
    /// Stored in templates, so it never changes.
    pub id: &'static str,
    pub label: &'static str,
    pub description: &'static str,
    /// What the action works on: `user`, `message_report`, `ban_request` or `detection_case`.
    /// Empty when it only needs whoever clicked.
    pub target: Option<&'static str>,
    /// Whether a missing target means whoever clicked.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub target_defaults_to_clicker: bool,
    /// Where the action can go: on a `button`, on a dropdown `option`, or both.
    pub placements: &'static [&'static str],
    /// The heading the editor lists the action under.
    pub group: &'static str,
}

/// The start of the custom ID of a button that runs an action.
pub const ACTION_BUTTON_PREFIX: &str = "ta:";

/// The start of the custom ID of a dropdown whose options run actions.
pub const ACTION_SELECT_PREFIX: &str = "tas:";

/// Every action, in the order the editor lists them.
pub const ACTIONS: &[Action] = &[
    Action {
        id: "report.resolve",
        label: "Resolve report",
        description: "Marks the report as handled.",
        target: Some("message_report"),
        target_defaults_to_clicker: false,
        placements: &["button", "option"],
        group: "Message reports",
    },
    Action {
        id: "report.disregard",
        label: "Disregard report",
        description: "Closes the report without action.",
        target: Some("message_report"),
        target_defaults_to_clicker: false,
        placements: &["button", "option"],
        group: "Message reports",
    },
    Action {
        id: "report.delete_message",
        label: "Delete reported message",
        description: "Deletes the message that was reported.",
        target: Some("message_report"),
        target_defaults_to_clicker: false,
        placements: &["button", "option"],
        group: "Message reports",
    },
    Action {
        id: "report.delete_reference",
        label: "Delete replied-to message",
        description: "Deletes the message the reported message replied to.",
        target: Some("message_report"),
        target_defaults_to_clicker: false,
        placements: &["button", "option"],
        group: "Message reports",
    },
    Action {
        id: "report.warn",
        label: "Warn reported user",
        description: "Opens a form to warn the reported user.",
        target: Some("message_report"),
        target_defaults_to_clicker: false,
        placements: &["button", "option"],
        group: "Message reports",
    },
    Action {
        id: "report.mute",
        label: "Mute reported user",
        description: "Opens a form to mute the reported user.",
        target: Some("message_report"),
        target_defaults_to_clicker: false,
        placements: &["button", "option"],
        group: "Message reports",
    },
    Action {
        id: "report.kick",
        label: "Kick reported user",
        description: "Opens a form to kick the reported user.",
        target: Some("message_report"),
        target_defaults_to_clicker: false,
        placements: &["button", "option"],
        group: "Message reports",
    },
    Action {
        id: "report.ban",
        label: "Ban reported user",
        description: "Opens a form to ban the reported user.",
        target: Some("message_report"),
        target_defaults_to_clicker: false,
        placements: &["button", "option"],
        group: "Message reports",
    },
    Action {
        id: "ban_request.accept",
        label: "Accept ban request",
        description: "Bans the user the request is about.",
        target: Some("ban_request"),
        target_defaults_to_clicker: false,
        placements: &["button", "option"],
        group: "Ban requests",
    },
    Action {
        id: "ban_request.deny",
        label: "Deny ban request",
        description: "Turns the request down, asking for a reason when required.",
        target: Some("ban_request"),
        target_defaults_to_clicker: false,
        placements: &["button", "option"],
        group: "Ban requests",
    },
    Action {
        id: "ban_request.disregard",
        label: "Disregard ban request",
        description: "Closes the request without a decision.",
        target: Some("ban_request"),
        target_defaults_to_clicker: false,
        placements: &["button", "option"],
        group: "Ban requests",
    },
    Action {
        id: "case.confirm",
        label: "Confirm case",
        description: "Confirms an AI Auto Moderation case and runs what its flow proposed. A case whose alert can't show everything only deletes.",
        target: Some("detection_case"),
        target_defaults_to_clicker: false,
        placements: &["button", "option"],
        group: "AI Auto Moderation",
    },
    Action {
        id: "case.dismiss",
        label: "Mark case as a false positive",
        description: "Closes the case and undoes what it did where it can.",
        target: Some("detection_case"),
        target_defaults_to_clicker: false,
        placements: &["button", "option"],
        group: "AI Auto Moderation",
    },
    Action {
        id: "case.delete_messages",
        label: "Delete flagged messages",
        description: "Deletes every message the case flagged, as whoever clicked.",
        target: Some("detection_case"),
        target_defaults_to_clicker: false,
        placements: &["button", "option"],
        group: "AI Auto Moderation",
    },
    Action {
        id: "case.warn",
        label: "Warn flagged member",
        description: "Opens a form to warn the case's member as whoever clicked.",
        target: Some("detection_case"),
        target_defaults_to_clicker: false,
        placements: &["button", "option"],
        group: "AI Auto Moderation",
    },
    Action {
        id: "case.mute",
        label: "Mute flagged member",
        description: "Opens a form to mute the case's member as whoever clicked.",
        target: Some("detection_case"),
        target_defaults_to_clicker: false,
        placements: &["button", "option"],
        group: "AI Auto Moderation",
    },
    Action {
        id: "case.kick",
        label: "Kick flagged member",
        description: "Opens a form to kick the case's member as whoever clicked.",
        target: Some("detection_case"),
        target_defaults_to_clicker: false,
        placements: &["button", "option"],
        group: "AI Auto Moderation",
    },
    Action {
        id: "case.ban",
        label: "Ban flagged member",
        description: "Opens a form to ban the case's member as whoever clicked.",
        target: Some("detection_case"),
        target_defaults_to_clicker: false,
        placements: &["button", "option"],
        group: "AI Auto Moderation",
    },
    Action {
        id: "message.dismiss",
        label: "Dismiss",
        description: "Removes the message it's on. Only works on a message only the clicker can see, such as a reply to them.",
        target: None,
        target_defaults_to_clicker: false,
        placements: &["button"],
        group: "Messages",
    },
    Action {
        id: "user.info",
        label: "User info",
        description: "Shows details about a user. Without a user, shows whoever clicked.",
        target: Some("user"),
        target_defaults_to_clicker: true,
        placements: &["button", "option"],
        group: "Users",
    },
];

pub fn find_action(id: &str) -> Option<&'static Action> {
    ACTIONS.iter().find(|action| action.id == id)
}

impl Action {
    /// Whether this can be the action's target: a Discord ID for a user, and otherwise a record's
    /// ID, counted from 1 in each server.
    pub(crate) fn accepts(&self, target: &str) -> bool {
        if matches!(self.target, None | Some("user")) {
            return is_snowflake(target);
        }

        // `parse` alone would take a leading + or 0.
        target.starts_with(|digit: char| matches!(digit, '1'..='9'))
            && target.parse::<i32>().is_ok()
    }

    pub(crate) fn needs_target(&self) -> bool {
        self.target.is_some() && !self.target_defaults_to_clicker
    }
}

pub(crate) fn is_snowflake(text: &str) -> bool {
    (17..=20).contains(&text.len()) && text.bytes().all(|byte| byte.is_ascii_digit())
}

/// Reads the action and its target back from a button's custom ID or an option's value. The target
/// is empty when none was given.
pub fn decode_action(value: &str) -> Option<(&'static Action, &str)> {
    let mut parts = value
        .strip_prefix(ACTION_BUTTON_PREFIX)
        .unwrap_or(value)
        .split(':');
    let action = find_action(parts.next()?)?;

    Some((action, parts.next().unwrap_or_default()))
}
