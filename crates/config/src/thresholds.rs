//! What happens when a member collects enough infractions.

use std::sync::{Arc, LazyLock};

use repaint_responses::{Object, VariableGroup, Variables};
use serde_json::{Value, json};

use crate::actions::{
    ChangeRoles, Delivery, SetRoles, at, check_template, has_unique_actions, template,
};
use crate::automod::{Ban, Kick, Mute, Warning, check_infraction_choice, identifier};
use crate::infractions::check_message;
use crate::rules::{Issues, Rule, choices, int, list, settings, switch, variants};
use crate::variables::{or_empty, shared_group, variable};

/// The most actions one threshold can run.
pub const MAX_THRESHOLD_ACTIONS: usize = 10;

/// What a threshold's messages can say: the infraction that reached it, its member, Repaint as
/// the one who acted, and the threshold.
pub static THRESHOLD_VARIABLES: LazyLock<Variables> = LazyLock::new(|| {
    let (window, definition) = variable(
        "threshold_window",
        "The time the infractions must fall within, or nothing without a limit.",
        "7 days",
    );
    let threshold = VariableGroup::from_iter([
        variable(
            "threshold_count",
            "How many infractions the threshold needs.",
            3,
        ),
        (window, or_empty(&definition)),
        variable(
            "threshold_action",
            "The kind of infraction the threshold counts.",
            "Warn",
        ),
        variable(
            "threshold_type",
            "Whether the threshold counts moderators' or automatic infractions.",
            "Manual",
        ),
    ]);

    let shared = ["common", "executor_member", "target_member", "infraction"];
    let mut groups: Vec<_> = shared.map(|name| shared_group(name).clone()).into();
    groups.push(Arc::new(threshold));
    Variables::new(groups)
});

choices! {
    /// The infractions a threshold can count.
    pub enum CountedKind {
        Warn,
        Mute,
        Kick,
        Ban,
    }

    pub enum CountedSource {
        /// Given by moderators.
        Manual,
        /// Given by Repaint.
        Automatic,
    }
}

settings! {
    pub struct Threshold {
        /// Stays the same when the threshold changes, so it doesn't run again for a member.
        pub id: String = identifier(),
        pub action: CountedKind = CountedKind::rule(),
        pub r#type: CountedSource = CountedSource::rule().default(CountedSource::Manual),
        /// How many infractions reach it.
        pub count: i64 = int().positive(),
        /// How close together they must be, in milliseconds.
        #[serde(skip_serializing_if = "Option::is_none")]
        pub time_window: Option<i64> = int().positive().optional(),
        pub actions: Vec<ThresholdAction> = list(ThresholdAction::rule())
            .at_least(1)
            .or("Add at least one action.")
            .at_most(MAX_THRESHOLD_ACTIONS)
            .refine(
                has_unique_actions,
                "Only Create Message actions can be added more than once.",
            )
            .refine(
                has_one_direct_message,
                "Only one Direct Message action can be added.",
            ),
        /// Whether every infraction past it runs the actions again.
        pub repeat_punishment: bool = switch(false),
    }
    check check_messages;

    /// Issues any of these, in this order.
    pub struct ThresholdInfractions {
        pub warn: Option<ThresholdWarning> = ThresholdWarning::rule().or_null(),
        pub mute: Option<ThresholdMute> = ThresholdMute::rule().or_null(),
        pub kick: Option<ThresholdKick> = ThresholdKick::rule().or_null(),
        pub ban: Option<ThresholdBan> = ThresholdBan::rule().or_null(),
    }
    check check_infractions;

    pub struct ThresholdWarning {
        pub ..warning: Warning,
        /// Whether what's set to happen after this punishment happens too.
        pub run_actions: bool = switch(true),
    }

    pub struct ThresholdMute {
        pub ..mute: Mute,
        pub run_actions: bool = switch(true),
    }

    pub struct ThresholdKick {
        pub ..kick: Kick,
        pub run_actions: bool = switch(true),
    }

    pub struct ThresholdBan {
        pub ..ban: Ban,
        pub run_actions: bool = switch(true),
    }

    pub struct PostMessage {
        pub template: Object = threshold_template(),
        pub ..delivery: Delivery,
    }

    pub struct DirectMessage {
        pub template: Object = threshold_template(),
    }
}

variants! {
    pub enum ThresholdAction {
        CreateInfractions(ThresholdInfractions),
        AddRoles(ChangeRoles),
        RemoveRoles(ChangeRoles),
        SetRoles(SetRoles),
        CreateMessage(PostMessage),
        DirectMessage(DirectMessage),
    }
}

fn threshold_template() -> Rule {
    template().default(json!({
        "content": "${target_mention} (`${target_id}`) reached ${threshold_count} ${threshold_action} infractions.",
        "allowed_mentions": { "parse": [] },
    }))
}

fn has_one_direct_message(actions: &Value) -> bool {
    let actions = actions.as_array().into_iter().flatten();
    actions
        .filter(|action| action["type"] == "DirectMessage")
        .count()
        <= 1
}

fn check_infractions(action: &ThresholdInfractions, issues: &mut Issues) {
    check_infraction_choice(
        [
            action.warn.is_some(),
            action.mute.is_some(),
            action.kick.is_some(),
            action.ban.is_some(),
        ],
        issues,
    );
}

fn check_messages(threshold: &Threshold, issues: &mut Issues) {
    for (index, action) in threshold.actions.iter().enumerate() {
        let path = at!["actions", index];
        match action {
            ThresholdAction::CreateMessage(PostMessage { template, delivery }) => {
                check_message(template, delivery, &THRESHOLD_VARIABLES, &path, issues);
            }
            ThresholdAction::DirectMessage(DirectMessage { template }) => {
                check_template(template, &THRESHOLD_VARIABLES, &path, issues);
            }
            _ => {}
        }
    }
}
