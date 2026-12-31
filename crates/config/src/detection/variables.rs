//! What flows and scan conditions can read. It's never anything a member wrote: detection matches
//! no text itself, and nothing built from a condition can quote them.

use std::sync::LazyLock;

use repaint_responses::VariableGroup;

use crate::variables::{Variable, list_variable, variable};

/// A list where each item is only its text, with an example of its own.
fn texts(name: &str, description: &str, item: &str, example: &str) -> Variable {
    let items = VariableGroup::from_iter([variable("value", item, example)]);
    list_variable(name, description, items)
}

/// About the signal that arrived.
pub static SIGNAL_VARIABLES: LazyLock<VariableGroup> = LazyLock::new(|| {
    VariableGroup::from_iter([
        variable(
            "signal.kind",
            "The signal's kind.",
            "repaint.content.filter_bypass",
        ),
        variable(
            "signal.source",
            "Where it came from: Content, Risk, Plugin, or Report.",
            "Content",
        ),
        variable(
            "signal.confidence",
            "How sure its source was, from 0 to 1.",
            0.8,
        ),
        variable(
            "signal.fallback",
            "Whether a fallback model produced it.",
            true,
        ),
        variable(
            "signal.channel_id",
            "Its channel's ID, or empty.",
            "123456789012345678",
        ),
        variable(
            "signal.category_id",
            "The ID of the category above its channel, or empty.",
            "",
        ),
    ])
});

/// About the member the signal is about.
pub static MEMBER_VARIABLES: LazyLock<VariableGroup> = LazyLock::new(|| {
    let roles = "The IDs of the roles they held.";
    VariableGroup::from_iter([
        variable(
            "member.account_age_hours",
            "How old their account was, in hours.",
            72,
        ),
        variable("member.is_member", "Whether they were in the server.", true),
        variable(
            "member.joined_hours",
            "How long they had been in the server, in hours.",
            12,
        ),
        texts("member.roles", roles, roles, "123456789012345678"),
        variable(
            "member.active_infractions",
            "Their infractions that hadn't expired.",
            1,
        ),
    ])
});

/// About the case, for a level's steps.
pub static CASE_VARIABLES: LazyLock<VariableGroup> = LazyLock::new(|| {
    VariableGroup::from_iter([
        variable("case.score", "The case's score now.", 140),
        variable("case.signals", "How many signals count.", 2),
        texts(
            "case.kinds",
            "The kinds of signal that count.",
            "A signal kind.",
            "repaint.content.filter_bypass",
        ),
        variable("case.is_new", "Whether the case is opening now.", true),
    ])
});

/// What a scan condition can read: the author and the channel, before anything is sent.
pub static SCAN_VARIABLES: LazyLock<VariableGroup> = LazyLock::new(|| {
    let mut variables = MEMBER_VARIABLES.clone();
    variables.extend([
        variable(
            "channel.id",
            "The message's channel ID.",
            "123456789012345678",
        ),
        variable(
            "channel.category_id",
            "The ID of the category above it, or empty.",
            "",
        ),
    ]);
    variables
});
