//! Punishments: what they need, who's told, and what happens after them.

use std::collections::HashSet;

use repaint_responses::{Object, Variables};
use repaint_text::{is_permanent, parse_duration};
use serde_json::{Value, json};

use crate::actions::{
    ChangeRoles, Delivery, INFRACTION_VARIABLES, REPEATED_ACTIONS, SetRoles, at, check_targets,
    check_template, has_unique_actions, mute_duration, template,
};
use crate::logging::Webhook;
use crate::rules::{
    Issues, PathPart, Rule, choices, ids, int, list, settings, switch, text, variant, variants,
};
use crate::thresholds::Threshold;

/// The furthest date JavaScript can hold, in milliseconds since 1970.
const LAST_DATE: f64 = 8_640_000_000_000_000.0;

choices! {
    pub enum InfractionKind {
        Warn,
        Mute,
        Kick,
        Ban,
        Unmute,
        Unban,
    }

    /// Changes to an infraction its member can be told about.
    pub enum ManagementNotification {
        ReasonUpdate,
        ExpirationUpdate,
        Deletion,
    }
}

settings! {
    pub struct Infractions {
        /// Whether punishments given in Discord itself are recorded.
        pub track_native_punishments: bool = switch(true),

        /// Whether messages purged with a punishment are added to its evidence as a transcript.
        pub purge_evidence: bool = switch(true),

        pub enforce_reason_on: Vec<InfractionKind> = every_kind(),
        pub notify_target_on: Vec<InfractionKind> = every_kind(),
        pub notify_target_on_management: Vec<ManagementNotification> =
            list(ManagementNotification::rule()).default(ManagementNotification::ALL),

        /// How many infractions a page of a list shows.
        pub list_page_size: i64 = int().between(1, 10).default(5),

        /// Roles whose members can't be punished.
        pub immune_roles: ImmuneRoles = ImmuneRoles::rule().filled(),

        /// Roles whose members can delete evidence, besides members with Manage Server. Anyone
        /// who can punish can add evidence.
        pub evidence_manager_roles: Vec<String> = ids().at_most(100).or_empty(),

        /// How many of the author's messages are kept when one is added as evidence from its
        /// menu, up to and including that one.
        pub message_evidence_count: i64 = int().between(1, 25).default(5),

        /// Posting evidence files again in a channel of the server's own.
        pub media_evidence: MediaEvidence = MediaEvidence::rule().filled(),

        pub defaults: Expirations = Expirations::rule().filled(),

        /// What else happens after a punishment automod didn't give.
        pub actions: InfractionActions = InfractionActions::rule().filled(),

        pub thresholds: Vec<Threshold> = list(Threshold::rule()).or_empty(),
    }
    check check_thresholds;

    pub struct ImmuneRoles {
        /// Immune to every punishment.
        pub global: Vec<String> = immune_roles(),
        pub warn: Vec<String> = immune_roles(),
        pub mute: Vec<String> = immune_roles(),
        pub kick: Vec<String> = immune_roles(),
        pub ban: Vec<String> = immune_roles(),
    }

    pub struct MediaEvidence {
        /// Turning it on takes accepting the warning.
        pub enabled: bool = switch(false),
        pub webhook: Option<Webhook> = Webhook::rule().or_null(),
        /// Whether the files of the message a moderator replies to are saved too. Flags override
        /// it for one command.
        pub save_replied_files: bool = switch(true),
        /// Whether deleting evidence, or its infraction, deletes its files.
        pub delete_stored_files: bool = switch(true),
        /// Whether deleting a message in the evidence channel deletes its evidence. Anyone who
        /// can delete messages there can then delete evidence.
        pub delete_with_message: bool = switch(false),
        /// Whether files are posted as spoilers.
        pub spoiler: bool = switch(true),
        /// Who accepted the warning. Repaint records it, whatever the dashboard sends.
        pub acceptance: Option<Acceptance> = Acceptance::rule().or_null(),
    }

    pub struct Acceptance {
        /// The version of the warning they were shown.
        pub version: i64 = int().least(1.0),
        pub user_id: String = text(),
        /// In milliseconds since 1970.
        pub accepted_at: i64 = int().least(0.0),
    }

    /// How long punishments last when a moderator doesn't say.
    pub struct Expirations {
        pub warning_expiration: Option<String> = expiration().or_null(),
        pub mute_expiration: Option<String> = expiration()
            .refine(
                |value| !value.as_str().is_some_and(is_permanent) && mute_duration(value),
                "Mute durations must be between 1 minute and 28 days.",
            )
            .or_null(),
        pub ban_expiration: Option<String> = expiration().or_null(),
    }

    pub struct CreateMessage {
        pub template: Object = template().default(json!({
            "content": "${target_mention} received ${infraction_action}. Case `${infraction_id}`.",
            "allowed_mentions": { "parse": [] },
        })),
        pub ..delivery: Delivery,
    }

    /// What happens after each punishment, in order. After a kick, ban or unban the member isn't
    /// here, so only messages can be sent.
    #[allow(non_snake_case)]
    pub struct InfractionActions {
        pub Warn: Vec<InfractionAction> = actions_with_roles(),
        pub Mute: Vec<InfractionAction> = actions_with_roles(),
        pub Kick: Vec<MessageAction> = messages(),
        pub Ban: Vec<MessageAction> = messages(),
        pub Unmute: Vec<InfractionAction> = actions_with_roles(),
        pub Unban: Vec<MessageAction> = messages(),
    }
    check check_actions;
}

variants! {
    pub enum InfractionAction {
        AddRoles(ChangeRoles),
        RemoveRoles(ChangeRoles),
        SetRoles(SetRoles),
        CreateMessage(CreateMessage),
    }
}

variants! {
    /// An action that works without the member being here.
    pub enum MessageAction {
        CreateMessage(CreateMessage),
    }
}

fn every_kind() -> Rule {
    list(InfractionKind::rule()).default(InfractionKind::ALL)
}

fn immune_roles() -> Rule {
    ids().at_most(25).or_empty()
}

fn actions_with_roles() -> Rule {
    list(InfractionAction::rule())
        .at_most(10)
        .refine(has_unique_actions, REPEATED_ACTIONS)
        .or_empty()
}

fn messages() -> Rule {
    list(variant::<CreateMessage>("CreateMessage", Vec::new()))
        .at_most(10)
        .or_empty()
}

/// A duration that ends, or a word for one that doesn't.
fn expiration() -> Rule {
    text()
        .trim()
        .at_least(1)
        .or("The duration cannot be empty.")
        .refine(
            |value| value.as_str().is_some_and(is_permanent) || ends(value),
            "Provide a positive duration or a permanent expiration.",
        )
}

/// Whether a duration ends on a date JavaScript can hold. A fixed date stands in for today, since
/// it makes no difference to durations anyone means.
pub(crate) fn ends(value: &Value) -> bool {
    const TODAY: f64 = 1_798_675_200_000.0;
    value
        .as_str()
        .and_then(parse_duration)
        .is_some_and(|duration| duration > 0.0 && TODAY + duration <= LAST_DATE)
}

/// Checks a message an action posts.
pub(crate) fn check_message(
    template: &Object,
    delivery: &Delivery,
    variables: &Variables,
    path: &[PathPart],
    issues: &mut Issues,
) {
    check_targets(
        &delivery.channel_id,
        delivery.reference_id.as_deref(),
        variables,
        path,
        issues,
    );
    check_template(template, variables, path, issues);
}

fn check_about_infraction(message: &CreateMessage, path: &[PathPart], issues: &mut Issues) {
    check_message(
        &message.template,
        &message.delivery,
        &INFRACTION_VARIABLES,
        path,
        issues,
    );
}

fn check_actions(actions: &InfractionActions, issues: &mut Issues) {
    let with_roles = |name, actions: &[InfractionAction], issues: &mut Issues| {
        for (index, action) in actions.iter().enumerate() {
            if let InfractionAction::CreateMessage(message) = action {
                check_about_infraction(message, &at![name, index], issues);
            }
        }
    };
    let messages = |name, actions: &[MessageAction], issues: &mut Issues| {
        for (index, MessageAction::CreateMessage(message)) in actions.iter().enumerate() {
            check_about_infraction(message, &at![name, index], issues);
        }
    };

    with_roles("Warn", &actions.Warn, issues);
    with_roles("Mute", &actions.Mute, issues);
    messages("Kick", &actions.Kick, issues);
    messages("Ban", &actions.Ban, issues);
    with_roles("Unmute", &actions.Unmute, issues);
    messages("Unban", &actions.Unban, issues);
}

fn check_thresholds(infractions: &Infractions, issues: &mut Issues) {
    let mut ids = HashSet::new();
    let mut counted = HashSet::new();
    for (index, threshold) in infractions.thresholds.iter().enumerate() {
        if !ids.insert(&threshold.id) {
            issues.add(
                at!["thresholds", index, "id"],
                "Another threshold has the same ID.",
            );
        }
        let counts = (
            threshold.action,
            threshold.r#type,
            threshold.count,
            threshold.time_window,
        );
        if !counted.insert(counts) {
            issues.add(
                at!["thresholds", index],
                "A threshold with the same action, type, count, and window already exists.",
            );
        }
    }
}
