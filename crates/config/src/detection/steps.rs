//! The steps of a flow. They're a smaller set than custom commands have: without waits, prompts or
//! loops, running them never takes more work than there are steps.

use repaint_text::parse_duration;
use serde_json::Value;

use crate::actions::{MAX_MUTE_DURATION, MIN_MUTE_DURATION, Plain, at};
use crate::custom_commands::{expression, step_id};
use crate::rules::{
    Issues, PathPart, Rule, any_of, boolean, choices, int, list, number, settings, text, variants,
};

/// The most steps one flow can have, counting nested ones.
pub const MAX_FLOW_STEPS: usize = 100;

/// How many levels deep a flow's steps can be inside each other.
pub const MAX_FLOW_DEPTH: usize = 8;

variants! {
    pub enum FlowStep {
        If(FlowIf),
        Switch(FlowSwitch),
        SetVariable(SetFlowVariable),
        /// Ends the steps it's in, and those around them.
        Stop(Plain),
        /// Keeps the signal that arrived from counting in this flow.
        Ignore(Plain),
        /// Closes the case, doing nothing to the member.
        Close(Plain),
        /// Leaves the case to a moderator, marked and with a new alert.
        Escalate(Plain),
        Route(RouteTo),
        /// Deletes the messages the case is about.
        DeleteContent(Plain),
        Infraction(PunishMember),
        /// Posts or updates the case's alert.
        Notify(Plain),
        /// Writes the case to the detection log.
        Log(Plain),
        AskJev(AskJev),
    }
}

choices! {
    pub enum FlowPunishment {
        Warn,
        Mute,
        Kick,
        Ban,
    }
}

settings! {
    pub struct FlowIf {
        pub condition: String = expression(),
        pub then: Vec<FlowStep> = flow_steps(),
        pub r#else: Vec<FlowStep> = flow_steps(),
    }

    pub struct FlowSwitch {
        pub value: String = expression(),
        pub cases: Vec<FlowCase> = list(FlowCase::rule())
            .at_least(1)
            .or("Add at least one case.")
            .at_most(25),
        pub default: Vec<FlowStep> = flow_steps(),
    }

    pub struct FlowCase {
        pub values: Vec<Value> = list(any_of(vec![text().at_most(200), number(), boolean()]))
            .at_least(1)
            .or("Add at least one value.")
            .at_most(25),
        pub steps: Vec<FlowStep> = flow_steps(),
    }

    /// Keeps a value as `vars.<name>`.
    pub struct SetFlowVariable {
        pub name: String = step_id(),
        pub value: String = expression(),
    }

    /// Moves the signal or the case to another flow.
    pub struct RouteTo {
        pub flow: String = text()
            .pattern(r"^[a-z0-9][a-z0-9_-]{0,31}$")
            .or("Choose a flow."),
    }

    pub struct PunishMember {
        pub action: FlowPunishment = FlowPunishment::rule(),
        /// How long it lasts, such as `1h`. Mutes need one.
        pub duration: Option<String> = text().trim().at_most(50).or_null(),
        /// Without one, the flow's default is used.
        pub reason: Option<String> = text().trim().at_least(1).at_most(1_024).or_null(),
    }
    check check_punishment;

    /// Asks Jev about the case's flagged messages and its member's recent ones, once for each case
    /// and signal. What Jev finds arrives as a signal that asks nothing more.
    pub struct AskJev {
        /// The custom signal to ask.
        pub signal: String = text()
            .pattern(r"^[a-z0-9][a-z0-9_]{0,31}$")
            .or("Choose a custom signal."),
        /// The most messages asked about.
        pub messages: i64 = int().between(1, 20).default(10),
    }
}

pub(super) fn flow_steps() -> Rule {
    list(FlowStep::rule()).at_most(MAX_FLOW_STEPS).or_empty()
}

fn check_punishment(step: &PunishMember, issues: &mut Issues) {
    let problem = match (step.action, step.duration.as_deref()) {
        (FlowPunishment::Kick, Some(_)) => "A kick can't have a duration.",
        (FlowPunishment::Mute, None) => "A mute needs a duration.",
        (_, None) => return,
        (action, Some(duration)) => match parse_duration(duration) {
            Some(duration) if duration > 0.0 => {
                let can_mute =
                    duration >= MIN_MUTE_DURATION as f64 && duration <= MAX_MUTE_DURATION as f64;
                if action != FlowPunishment::Mute || can_mute {
                    return;
                }
                "A mute lasts from 1 minute to 28 days."
            }
            _ => "Use a duration such as 1h or 7d.",
        },
    };
    issues.add(at!["duration"], problem);
}

impl FlowStep {
    /// Whether it does something about a case, rather than deciding what to do.
    pub fn is_action(&self) -> bool {
        matches!(
            self,
            Self::DeleteContent(_)
                | Self::Infraction(_)
                | Self::Notify(_)
                | Self::Log(_)
                | Self::AskJev(_)
        )
    }

    /// The lists of steps inside this one, and where in it each is.
    pub fn branches(&self) -> Vec<(Vec<PathPart>, &[FlowStep])> {
        match self {
            Self::If(step) => vec![
                (at!["then"].into(), &step.then),
                (at!["else"].into(), &step.r#else),
            ],
            Self::Switch(step) => {
                let cases = step.cases.iter().enumerate();
                cases
                    .map(|(index, case)| (at!["cases", index, "steps"].into(), &case.steps[..]))
                    .chain([(at!["default"].into(), &step.default[..])])
                    .collect()
            }
            _ => Vec::new(),
        }
    }
}
