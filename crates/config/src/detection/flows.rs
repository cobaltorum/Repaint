//! Flows: which signals each listens to, when it opens cases, and what it does with them.

use std::collections::{HashMap, HashSet};

use serde_json::Value;

use super::kind_name;
use super::kinds::{MODERATOR_FLAG, Source};
use super::plan::Place;
use super::steps::{FlowStep, flow_steps};
use crate::actions::{at, is_unique_by};
use crate::rules::{
    Issues, PathPart, Rule, Settings, choices, int, list, number, settings, switch, text,
};
use crate::tiers::Limit;

/// The most flows a signal or case can be passed along.
pub const MAX_ROUTES: usize = 3;

settings! {
    pub struct Flow {
        /// Cases keep it, so changing it starts the flow over.
        pub id: String = text()
            .pattern(r"^[a-z0-9][a-z0-9_-]{0,31}$")
            .or("Use up to 32 lowercase letters, digits, - or _."),
        /// The name shown on cases.
        pub name: String = text().trim().at_least(1).at_most(80),
        pub enabled: bool = switch(true),
        pub listens: Listens = Listens::rule().filled(),
        pub case_subject: CaseSubject = CaseSubject::rule().default(CaseSubject::Member),
        /// The score a case needs to open.
        pub threshold: i64 = int().between(1, 10_000).default(100),
        /// The weight from which one signal is enough to open a case, however few kinds count.
        pub strong_weight: i64 = int().between(1, 1_000).default(60),
        /// How many different kinds open a case without a strong signal.
        pub min_kinds: i64 = int().between(1, 10).default(2),
        /// How much the score must rise for another alert.
        pub band_width: i64 = int().between(1, 10_000).default(50),
        /// What runs as a signal arrives, before it counts.
        pub on_signal: Vec<FlowStep> = flow_steps(),
        pub on_review: ReviewSteps = ReviewSteps::rule().filled(),
        /// From the lowest score to the highest. A score below them all waits for review.
        pub levels: Vec<Level> = list(Level::rule()).at_most(10).or_empty(),
        pub safety: Safety = Safety::rule().filled(),
        pub overflow: Overflow = Overflow::rule().default(Overflow::Refuse),
    }
    check check_flow;

    /// The signals a flow receives: all from these sources, and these kinds.
    pub struct Listens {
        pub sources: Vec<Source> = list(Source::rule()).at_most(4).or_empty(),
        pub kinds: Vec<String> = list(kind_name()).at_most(100).or_empty(),
    }

    /// What runs when a moderator gives a verdict. It can only notify and log.
    pub struct ReviewSteps {
        pub confirmed: Vec<FlowStep> = flow_steps(),
        pub false_positive: Vec<FlowStep> = flow_steps(),
    }

    /// What a flow does once a case's score is high enough.
    pub struct Level {
        /// The lowest score it's for.
        pub min_score: i64 = int().between(1, 100_000),
        pub review: Review = Review::rule().default(Review::Manual),
        /// Run once, when a case first reaches the level.
        pub steps: Vec<FlowStep> = flow_steps(),
    }

    /// What it takes to act without a moderator.
    pub struct Safety {
        /// The lowest confidence that justifies an automatic action.
        pub min_action_confidence: f64 = number().between(0, 1).default(0.5),
        /// Whether a fallback model's results can justify one.
        pub act_on_fallback: bool = switch(false),
    }
}

choices! {
    pub enum CaseSubject {
        /// A message's signals gather in a case about its author.
        Member = "member",
        /// Each message has a case of its own.
        Signal = "signal",
    }

    pub enum Review {
        /// The level acts and closes the case by itself.
        Automatic = "automatic",
        /// The level waits for a moderator.
        Manual = "manual",
    }

    /// What happens to a new case while the server has as many open cases as it can.
    pub enum Overflow {
        Refuse = "refuse",
        ExpireOldest = "expire_oldest",
        CloseAutomatically = "close_automatically",
    }
}

impl Flow {
    /// A flow that Repaint sets up itself.
    pub(super) fn built_in(settings: Value) -> Self {
        match Self::read(settings) {
            Ok(flow) => flow,
            Err(issues) => panic!("a built-in flow should pass: {issues:?}"),
        }
    }

    pub fn listens_to(&self, source: Source, kind: &str) -> bool {
        // A moderator's flag only reaches the flow they chose, which is told of it directly.
        kind != MODERATOR_FLAG.kind
            && (self.listens.sources.contains(&source)
                || self.listens.kinds.iter().any(|listed| listed == kind))
    }

    /// Whether it lists a kind that starts with `prefix`.
    pub(super) fn listens_to_any(&self, prefix: &str) -> bool {
        self.listens
            .kinds
            .iter()
            .any(|kind| kind.starts_with(prefix))
    }
}

pub(super) fn flows() -> Rule {
    list(Flow::rule())
        .at_most(Limit::DetectionFlows.ceiling() as usize)
        .refine(
            |flows| is_unique_by(flows, "id"),
            "Give every flow its own ID.",
        )
        .check(|flows: &Vec<Flow>, issues| check_routes(flows, issues))
        .or_empty()
}

fn check_flow(flow: &Flow, issues: &mut Issues) {
    if flow.listens.sources.is_empty() && flow.listens.kinds.is_empty() {
        issues.add(at!["listens"], "Choose at least one source or signal kind.");
    }
    for issue in flow.analyze().issues {
        issues.add(issue.path, issue.message);
    }

    let mut previous = 0;
    for (index, level) in flow.levels.iter().enumerate() {
        let path = at!["levels", index, "min_score"];
        if level.min_score < flow.threshold {
            issues.add(path, "A level can't start below the flow's threshold.");
        } else if level.min_score <= previous {
            issues.add(path, "List levels from the lowest score to the highest.");
        }
        previous = level.min_score;
    }
}

/// Where a Route step is, and the flow it moves to.
struct Found {
    path: Vec<PathPart>,
    from: usize,
    to: String,
    place: Place,
}

/// Checks that no route leads nowhere, runs in a circle, or splits one case into several.
fn check_routes(flows: &[Flow], issues: &mut Issues) {
    let routes: Vec<Found> = flows
        .iter()
        .enumerate()
        .flat_map(|(from, flow)| {
            flow.analyze().routes.into_iter().map(move |route| Found {
                path: [&at![from][..], &route.path, &at!["flow"]].concat(),
                from,
                to: route.flow,
                place: route.place,
            })
        })
        .collect();
    let by_id: HashMap<&str, usize> = flows
        .iter()
        .enumerate()
        .map(|(index, flow)| (flow.id.as_str(), index))
        .collect();

    let problems = issues.len();
    for route in &routes {
        let from = &flows[route.from];
        let Some(target) = by_id.get(route.to.as_str()).map(|index| &flows[*index]) else {
            issues.add(&route.path[..], "There's no such flow.");
            continue;
        };
        if target.id == from.id {
            issues.add(&route.path[..], "A flow can't route to itself.");
        } else if route.place == Place::Level && target.case_subject != from.case_subject {
            issues.add(
                &route.path[..],
                format!(
                    "A case can only move to a flow that gathers cases the same way, and \"{}\" doesn't.",
                    target.name
                ),
            );
        }
    }
    if issues.len() > problems {
        return;
    }

    let mut onwards: HashMap<&str, Vec<&str>> = HashMap::new();
    for route in &routes {
        // Of flows that share an ID, routes lead to the last one.
        if by_id[flows[route.from].id.as_str()] != route.from {
            continue;
        }
        let targets = onwards.entry(&flows[route.from].id).or_default();
        targets.push(&route.to);
    }
    let mut lengths = HashMap::new();
    for route in &routes {
        let mut seen = HashSet::from([flows[route.from].id.as_str()]);
        match longest_route(&onwards, &mut lengths, &route.to, &mut seen) {
            None => issues.add(
                &route.path[..],
                "Routes can't lead back to a flow they came from.",
            ),
            Some(length) if length + 1 > MAX_ROUTES => issues.add(
                &route.path[..],
                format!("Routes can pass a signal along at most {MAX_ROUTES} times."),
            ),
            Some(_) => {}
        }
    }
}

/// The most routes in a row from a flow, or nothing when they lead back to one already passed.
fn longest_route<'f>(
    onwards: &HashMap<&'f str, Vec<&'f str>>,
    lengths: &mut HashMap<&'f str, usize>,
    id: &'f str,
    seen: &mut HashSet<&'f str>,
) -> Option<usize> {
    if seen.contains(id) {
        return None;
    }
    if let Some(length) = lengths.get(id) {
        return Some(*length);
    }

    seen.insert(id);
    let mut longest = 0;
    for next in onwards.get(id).into_iter().flatten() {
        longest = longest.max(longest_route(onwards, lengths, next, seen)? + 1);
    }
    seen.remove(id);
    lengths.insert(id, longest);
    Some(longest)
}
