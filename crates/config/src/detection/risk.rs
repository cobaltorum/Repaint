//! Risk Analysis: checks that need no AI, such as young accounts and waves of joins.

use super::kinds::Source;
use super::{Detection, Flow};
use crate::logging::Webhook;
use crate::rules::{Rule, ids, int, number, settings, switch};

/// The ID of the flow that's added when a check is turned on.
pub const RISK_FLOW: &str = "risk";

/// What the kind of every check starts with.
const KIND_PREFIX: &str = "repaint.risk.";

/// A whole number within limits, and what it starts as.
fn whole(least: i64, most: i64, initial: i64) -> Rule {
    int().between(least, most).default(initial)
}

/// Declares the checks' settings and a name for each.
macro_rules! checks {
    ($($check:ident = $field:ident: $settings:ident,)*) => {
        settings! {
            pub struct RiskAnalysis {
                /// How long a check waits before it tells of the same subject again.
                pub cooldown_minutes: i64 = whole(1, 1_440, 10),
                $(pub $field: $settings = $settings::rule().filled(),)*
                pub peaks: Peaks = Peaks::rule().filled(),
            }
        }

        #[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
        pub enum RiskCheck { $($check,)* }

        impl RiskCheck {
            pub const ALL: &[Self] = &[$(Self::$check,)*];

            /// What its settings are under.
            pub fn name(self) -> &'static str {
                match self { $(Self::$check => stringify!($field),)* }
            }

            /// The kind of its signals.
            pub const fn kind(self) -> &'static str {
                match self {
                    $(Self::$check => concat!("repaint.risk.", stringify!($field)),)*
                }
            }
        }

        impl RiskAnalysis {
            pub fn is_on(&self, check: RiskCheck) -> bool {
                match check { $(RiskCheck::$check => self.$field.enabled,)* }
            }

            fn set(&mut self, check: RiskCheck, enabled: bool) {
                match check { $(RiskCheck::$check => self.$field.enabled = enabled,)* }
            }
        }
    };
}

checks! {
    YoungAccount = young_account: YoungAccount,
    BannedName = banned_name: BannedName,
    QuickReturn = quick_return: QuickReturn,
    LinkedBanned = linked_banned: Check,
    JoinWave = join_wave: JoinWave,
    CopyPaste = copy_paste: CopyPaste,
    MassMention = mass_mention: MassMention,
    ChannelSpike = channel_spike: ChannelSpike,
    FlagSurge = flag_surge: FlagSurge,
    HostileChannel = hostile_channel: HostileChannel,
    NameRule = name_rule: Check,
    JoinScreen = join_screen: Check,
}

settings! {
    /// A check with nothing to set.
    pub struct Check {
        pub enabled: bool = switch(false),
    }

    pub struct YoungAccount {
        pub enabled: bool = switch(false),
        pub younger_than_days: i64 = whole(1, 365, 14),
    }

    pub struct BannedName {
        pub enabled: bool = switch(false),
        /// How alike a name must be to a banned member's.
        pub alike_percent: i64 = whole(50, 100, 80),
        /// How long a banned member's names are kept and compared.
        pub banned_within_days: i64 = whole(1, 90, 30),
        pub compare_avatars: bool = switch(false),
        pub avatar_alike_percent: i64 = whole(80, 100, 90),
        /// How sure a signal is when only the avatar is alike.
        pub avatar_alone_percent: i64 = whole(1, 100, 45),
    }

    pub struct QuickReturn {
        pub enabled: bool = switch(false),
        /// How soon after a kick or a lifted ban a join counts.
        pub within_days: i64 = whole(1, 90, 7),
    }

    pub struct JoinWave {
        pub enabled: bool = switch(false),
        pub joins: i64 = whole(2, 1_000, 10),
        pub within_seconds: i64 = whole(5, 3_600, 60),
    }

    pub struct CopyPaste {
        pub enabled: bool = switch(false),
        /// How many new members must post nearly the same message.
        pub members: i64 = whole(2, 20, 3),
        pub joined_within_hours: i64 = whole(1, 168, 24),
    }

    pub struct MassMention {
        pub enabled: bool = switch(false),
        /// How many members and roles one message must mention.
        pub mentions: i64 = whole(2, 100, 8),
    }

    pub struct ChannelSpike {
        pub enabled: bool = switch(false),
        /// The fewest messages a minute that can be a spike.
        pub messages_per_minute: i64 = whole(5, 1_000, 20),
        /// How many times busier than usual the channel must be.
        pub times_usual: i64 = whole(2, 100, 4),
    }

    pub struct FlagSurge {
        pub enabled: bool = switch(false),
        pub signals: i64 = whole(2, 1_000, 5),
        pub within_minutes: i64 = whole(1, 60, 5),
    }

    pub struct HostileChannel {
        pub enabled: bool = switch(false),
        /// The mean of OpenAI's scores that makes a channel hostile, from 0 to 1.
        pub mean_score: f64 = number().least(0.05).most(1.0).default(0.4),
        /// How many messages the mean is taken over.
        pub messages: i64 = whole(5, 200, 20),
        /// The most messages sampled for it each minute.
        pub samples_per_minute: i64 = whole(1, 20, 20),
    }

    /// Where a channel spike, a flag surge or a wave of joins is posted while it lasts.
    pub struct Peaks {
        pub webhook: Option<Webhook> = Webhook::rule().or_null(),
        pub mention_roles: Vec<String> = ids().at_most(10).or_empty(),
        /// How soon the same peak can be posted again.
        pub repeat_after_minutes: i64 = whole(1, 1_440, 10),
    }
}

impl RiskCheck {
    /// The check that sends a kind of signal.
    pub fn from_kind(kind: &str) -> Option<Self> {
        let name = kind.strip_prefix(KIND_PREFIX)?;
        Self::ALL.iter().copied().find(|check| check.name() == name)
    }
}

impl Flow {
    /// The flow that's added when a check is turned on. The server can change it from then on. It
    /// opens a case at 60, since most checks weigh little: one strong check or two weaker ones.
    pub fn risk() -> Self {
        Self::built_in(serde_json::json!({
            "id": RISK_FLOW,
            "name": "Risk Analysis",
            "listens": { "sources": [Source::Risk] },
            "threshold": 60,
            "overflow": "expire_oldest",
            "levels": [{
                "min_score": 60,
                "review": "manual",
                "steps": [{ "type": "Notify" }, { "type": "Log" }],
            }],
        }))
    }
}

impl Detection {
    /// Turns a check on or off. Turning one on adds the Risk Analysis flow unless it's already
    /// there or another flow receives risk signals. Returns `false`, having changed nothing, when
    /// there's no room for it.
    pub fn set_risk_check(&mut self, check: RiskCheck, enabled: bool, flow_limit: usize) -> bool {
        let has_flow = self.running_flows(flow_limit).any(|flow| {
            flow.listens.sources.contains(&Source::Risk) || flow.listens_to_any(KIND_PREFIX)
        });
        let is_ready = !enabled || has_flow || self.add_flow(RISK_FLOW, flow_limit, Flow::risk);
        if is_ready {
            self.risk_analysis.set(check, enabled);
        }
        is_ready
    }

    /// Whether a check's signals would reach anything. Nothing is gathered for one that wouldn't.
    pub fn hears(&self, check: RiskCheck, flow_limit: usize) -> bool {
        self.enabled
            && self.risk_analysis.is_on(check)
            && self
                .running_flows(flow_limit)
                .any(|flow| flow.listens_to(Source::Risk, check.kind()))
    }
}
