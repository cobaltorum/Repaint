//! Members reporting messages to moderators.

use serde_json::{Value, json};

use crate::infractions::ends;
use crate::logging::Webhook;
use crate::reminders::Reminder;
use crate::rules::{
    Rule, Settings, any_of, choices, id, ids, int, list, one_of, settings, switch, text,
};

/// How long a block that ends can last, in milliseconds.
pub const MIN_BLOCK: i64 = 60_000;
pub const MAX_BLOCK: i64 = 365 * 86_400_000;

settings! {
    pub struct MessageReports {
        pub enabled: bool = switch(false),

        /// Where reports are reviewed.
        pub webhook: Option<Webhook> = Webhook::rule().or_null(),

        /// Whether reporters have to give a reason, in a form.
        pub enforce_report_reason: bool = switch(true),
        pub reason_modal: ReasonForm = ReasonForm::rule().filled(),

        /// The reason used when reporters don't have to give one.
        pub default_reason: Option<String> = text().trim().at_least(1).at_most(1_024).or_null(),

        /// Whether the message's author must still be a member.
        pub enforce_member_in_guild: bool = switch(true),

        /// Whether a reviewed report's message is deleted instead of updated.
        pub delete_submission_on_review: bool = switch(false),

        /// How long until a report nobody touched is disregarded.
        pub auto_disregard_after: Option<String> = text()
            .trim()
            .at_least(1)
            .or("The duration cannot be empty.")
            .refine(ends, "Provide a positive duration.")
            .or_null(),

        /// What Repaint does with reports by itself.
        pub automation: Automation = Automation::rule().filled(),

        /// Roles whose members can't be reported.
        pub immune_roles: Vec<String> = ids().or_empty(),

        /// Who a new report pings: role IDs, `here` and `everyone`.
        pub notify_roles: Vec<String> =
            list(any_of(vec![one_of(["here", "everyone"]), id()])).or_empty(),

        /// The only roles whose members can review. Discord permissions don't let anyone.
        pub reviewer_roles: Vec<String> = ids().or_empty(),

        /// Whether acting on a report also takes what doing it yourself would: the command, such
        /// as /ban, and its Discord permission.
        pub require_discord_permissions: bool = switch(false),

        /// Members who can't report.
        pub blacklisted_users: Vec<ReportBlock> = list(report_block()).or_empty(),

        pub reminder: Reminder = Reminder::rule().filled(),
    }

    /// The form that asks reporters for a reason.
    pub struct ReasonForm {
        pub title: String = text().trim().at_least(1).at_most(45).default("Report Message"),
        pub label: String = text().trim().at_least(1).at_most(45).default("Reason"),
        pub placeholder: Option<String> = text().trim().at_least(1).at_most(100).or_null(),
    }

    pub struct Automation {
        /// What happens to a waiting report when its message is deleted.
        pub on_message_deleted: DeletionOutcomes = DeletionOutcomes::rule().filled(),
        /// Whether resolving a report deletes its message.
        pub delete_message_on_resolve: bool = switch(false),
    }

    /// By who deleted it. Nothing happens when Repaint can't tell.
    pub struct DeletionOutcomes {
        /// Repaint by itself: automod or custom commands.
        pub repaint: DeletionOutcome = outcome(),
        /// A moderator through Repaint, including from the report.
        pub reviewer: DeletionOutcome = outcome(),
        /// A moderator in Discord.
        pub moderator: DeletionOutcome = outcome(),
        /// Another bot.
        pub bot: DeletionOutcome = outcome(),
        /// A ban that deleted messages.
        pub ban: DeletionOutcome = outcome(),
        /// The author, or a bot deleting one message: Discord logs neither.
        pub author: DeletionOutcome = outcome(),
    }

    /// A member who can't report.
    pub struct ReportBlock {
        pub user_id: String = id(),
        /// When it ends, in seconds since 1970. Without it, it lasts until it's lifted.
        pub until: Option<i64> = int().positive().or_null(),
    }
}

choices! {
    pub enum DeletionOutcome {
        Nothing = "none",
        Resolve = "resolve",
        Disregard = "disregard",
    }
}

fn outcome() -> Rule {
    DeletionOutcome::rule().default(DeletionOutcome::Nothing)
}

/// Older settings listed only the member's ID, which is a block without an end.
fn report_block() -> Rule {
    let only_id = id().then(|user_id: Value, _| Some(json!({ "user_id": user_id, "until": null })));
    any_of(vec![only_id, ReportBlock::rule()])
}

impl ReportBlock {
    /// Whether it still applies at a time, in milliseconds since 1970.
    pub fn is_active(&self, now: i64) -> bool {
        self.until
            .is_none_or(|until| until.saturating_mul(1_000) > now)
    }
}

impl MessageReports {
    /// What keeps a member from reporting now. The longest block counts when they have several.
    pub fn block_of(&self, user_id: &str, now: i64) -> Option<&ReportBlock> {
        self.blacklisted_users
            .iter()
            .filter(|block| block.user_id == user_id && block.is_active(now))
            .max_by_key(|block| block.until.unwrap_or(i64::MAX))
    }

    /// Replaces a member's blocks, or lifts them when there's no new one. Blocks that ended are
    /// dropped too, since nothing else removes them.
    pub fn set_block(&mut self, user_id: &str, block: Option<ReportBlock>, now: i64) {
        self.blacklisted_users
            .retain(|block| block.user_id != user_id && block.is_active(now));
        self.blacklisted_users.extend(block);
    }
}
