//! Runs unsaved flows over the signals a server already has, to show what they'd have done.

use std::collections::{HashMap, HashSet};

use indexmap::IndexMap;
use jiff::{SignedDuration, Timestamp};
use repaint_config::{
    Settings,
    detection::{
        Analysis, CaseChange, Detection, Evaluation, Flow, Input, MAX_ROUTE_HOPS, OpenCase, Queue,
        Subject, SubjectKind, WeightedSignal, action_params, evaluate, sort_arrivals,
    },
    tiers::{Limit, ServerLimits},
};
use serde_json::{Value, json};

use super::cases::{MAX_CANDIDATES, millisecond, newest_signals, with_outside};
use crate::{
    app::App,
    lib::{handling::Failure, settings::GuildSettings},
};

/// The most signals a test reads, from the newest on.
const MAX_TESTED_SIGNALS: i64 = 2_000;

/// A case that the flows would have opened.
pub struct SimulatedCase {
    pub flow_name: String,
    pub subject: Subject,
    pub state: OpenCase,
    pub status: &'static str,
    pub is_unread: bool,
    actions: Vec<SimulatedAction>,
}

struct SimulatedAction {
    what: String,
    is_proposed: bool,
}

impl SimulatedCase {
    pub fn describe_actions(&self) -> Vec<String> {
        let actions = self.actions.iter().map(|action| {
            if action.is_proposed {
                format!("{}, proposed", action.what)
            } else {
                action.what.clone()
            }
        });
        actions.collect()
    }
}

/// What the flows would have done.
#[derive(Default)]
pub struct Simulated {
    pub signals: usize,
    pub cases: Vec<SimulatedCase>,
    /// How many signals steps kept from counting, or passed on to another flow.
    pub ignored: usize,
    pub routed: usize,
    /// How often a new case had no room.
    pub refused: usize,
}

/// Tests unsaved settings, and changes nothing.
///
/// # Returns
///
/// What they'd have done, or why they can't be tested.
pub async fn test_flows(
    app: &App,
    settings: &GuildSettings,
    draft: &str,
) -> Result<Result<Simulated, String>, Failure> {
    let Ok(draft) = serde_json::from_str::<Value>(draft) else {
        return Ok(Err("The settings couldn't be read.".to_owned()));
    };

    let detection = match Detection::read(draft) {
        Ok(detection) => detection,
        Err(issues) => {
            let problem = issues.first().map(|issue| issue.message.clone());
            let fallback = || "Fix the settings' problems before testing them.".to_owned();
            return Ok(Err(problem.unwrap_or_else(fallback)));
        }
    };

    let days = settings.limit(Limit::SignalRetentionDays);
    let since = Timestamp::now() - SignedDuration::from_hours(days * 24);

    let mut connection = app.database.get().await?;
    let signals = newest_signals(&mut connection, settings.id, since, MAX_TESTED_SIGNALS).await?;
    drop(connection);

    let limits = settings.plan.limits.clone();
    let simulated =
        tokio::task::spawn_blocking(move || simulate(&detection, &limits, signals)).await;

    Ok(Ok(simulated.map_err(|error| {
        Failure::Other(format!("the flow test crashed: {error}"))
    })?))
}

fn simulate(
    detection: &Detection,
    limits: &ServerLimits,
    mut signals: Vec<(WeightedSignal, Subject)>,
) -> Simulated {
    let count = signals.len();
    signals.sort_by_key(|(signal, _)| observed_at(signal));
    let signals = signals.into_iter().map(|(mut signal, subject)| {
        let known = detection.known_kind(&signal.kind, limits);
        let known = known.filter(|known| known.enabled);
        signal.weight = known
            .as_ref()
            .map_or(0, |known| known.weigh(signal.confidence));

        Stored {
            signal,
            subject,
            is_known: known.is_some(),
        }
    });

    let flows: Vec<_> = detection
        .flows
        .iter()
        .take(limits.get(Limit::DetectionFlows) as usize)
        .map(|flow| (flow, flow.analyze()))
        .collect();

    let mut simulation = Simulation {
        used: vec![HashSet::new(); flows.len()],
        flows,
        signals: signals.collect(),
        open: IndexMap::new(),
        waiting: HashMap::new(),
        open_limit: limits.get(Limit::OpenCases),
        done: Simulated {
            signals: count,
            ..Simulated::default()
        },
    };

    simulation.run();

    simulation.done
}

fn observed_at(signal: &WeightedSignal) -> i64 {
    signal
        .context
        .as_ref()
        .map_or(0, |context| context.observed_at)
}

struct Stored {
    signal: WeightedSignal,
    subject: Subject,
    /// Whether flows receive its kind at all.
    is_known: bool,
}

/// A flow, by its place, and what its case is about.
type Key = (usize, SubjectKind, String);

/// Signals that come to a flow with a case from another.
struct Moving {
    signals: Vec<WeightedSignal>,
    must_wait: bool,
}

struct Simulation<'d> {
    flows: Vec<(&'d Flow, Analysis)>,
    /// Oldest first.
    signals: Vec<Stored>,
    /// Where each open case is among all, in the order they opened.
    open: IndexMap<Key, usize>,
    /// Which signals each flow used.
    used: Vec<HashSet<i32>>,
    /// The signals that flows haven't used, as their places.
    waiting: HashMap<Key, Vec<usize>>,
    open_limit: i64,
    done: Simulated,
}

impl Simulation<'_> {
    fn run(&mut self) {
        for index in 0..self.signals.len() {
            let Stored {
                signal, subject, ..
            } = &self.signals[index];
            let now = observed_at(signal);
            let flows = self.flows.iter().enumerate();
            let listening = flows.filter(|(_, (flow, _))| {
                flow.enabled && flow.listens_to(signal.source, &signal.kind)
            });
            let mut work: Vec<_> = listening
                .map(|(place, (flow, _))| (place, flow.case_subject.of(subject)))
                .collect();
            for (flow, subject) in &work {
                self.give(*flow, subject, index);
            }

            for _ in 0..=MAX_ROUTE_HOPS {
                let mut next = Vec::new();
                for (flow, subject) in work {
                    next.extend(self.evaluate(flow, &subject, now, None).1);
                }
                work = next;
            }
        }
    }

    fn give(&mut self, flow: usize, subject: &Subject, signal: usize) {
        self.waiting
            .entry(key(flow, subject))
            .or_default()
            .push(signal);
    }

    /// Runs a flow over its unused signals about something, as the bot would have then.
    ///
    /// # Returns
    ///
    /// Whether its case took what moved to it, and which flows have to run next.
    fn evaluate(
        &mut self,
        place: usize,
        subject: &Subject,
        now: i64,
        moving: Option<Moving>,
    ) -> (bool, Vec<(usize, Subject)>) {
        let key = key(place, subject);
        let flow = self.flows[place].0;
        let case = self.open.get(&key).copied();
        if let Some(case) = case {
            let attached = &mut self.done.cases[case].state.signals;
            attached.retain(|signal| signal.expires_at > now);
        }

        let signals = &self.signals;
        let used = &self.used[place];
        let waiting = self.waiting.entry(key.clone()).or_default();
        waiting.retain(|index| {
            let signal = &signals[*index].signal;
            signal.expires_at > now && !used.contains(&signal.id)
        });

        let newest = waiting.len().saturating_sub(MAX_CANDIDATES as usize);
        let arrived = waiting[newest..].iter().map(|index| &signals[*index]);
        let mut arrived: Vec<_> = arrived
            .filter(|stored| stored.is_known)
            .map(|stored| stored.signal.clone())
            .collect();
        let (moved, must_wait) = match moving {
            Some(moving) => (Some(moving.signals), moving.must_wait),
            None => (None, false),
        };
        arrived.extend(moved.iter().flatten().cloned());

        let sorted = with_outside(millisecond(now), |outside| {
            sort_arrivals(&self.flows[place].1.arrival, &arrived, outside)
        });
        let mut counted: Vec<_> = sorted
            .counted
            .iter()
            .map(|index| arrived[*index].clone())
            .collect();

        for index in &sorted.ignored {
            self.used[place].insert(arrived[*index].id);
            self.done.ignored += 1;
        }

        let mut next = Vec::new();
        for (index, target) in &sorted.routed {
            let signal = &arrived[*index];
            let target = self.place_of(target);
            let target = target.filter(|target| !self.used[*target].contains(&signal.id));
            let stored = self.stored(signal.id);
            let Some((target, stored)) = target.zip(stored) else {
                counted.push(signal.clone());
                continue;
            };

            self.used[place].insert(signal.id);
            let subject = self.flows[target]
                .0
                .case_subject
                .of(&self.signals[stored].subject);
            self.give(target, &subject, stored);
            self.done.routed += 1;
            next.push((target, subject));
        }

        let input = Input {
            flow,
            analysis: &self.flows[place].1,
            open_case: case.map(|case| &self.done.cases[case].state),
            arrived: &counted,
            queue: Queue {
                open_count: self.open.len() as i64 - i64::from(moved.is_some()),
                limit: self.open_limit,
                has_open_case_of_flow: self.open.keys().any(|(flow, ..)| *flow == place),
            },
            now,
            must_wait,
            must_open: false,
        };

        let change = match with_outside(millisecond(now), |outside| evaluate(&input, outside)) {
            Evaluation::Change(change) => change,
            Evaluation::None { .. } => return (false, next),
            Evaluation::Refused { .. } => {
                self.done.refused += 1;
                return (false, next);
            }
        };

        if let Some(moved) = &moved
            && !counted
                .iter()
                .any(|signal| moved.iter().any(|it| it.id == signal.id))
        {
            return (false, next);
        }

        if change.expires_oldest {
            let oldest = self.open.keys().find(|(flow, ..)| *flow == place).cloned();
            if let Some(case) = oldest.and_then(|oldest| self.open.shift_remove(&oldest)) {
                self.done.cases[case].status = "expired";
            }
        }

        self.used[place].extend(counted.iter().map(|signal| signal.id));
        let case = self.save(&key, subject, case, &change, counted, sorted.is_unread);
        if let Some(target) = change.route
            && change.closes.is_none()
        {
            next.extend(self.route(case, &key, subject, now, &target));
        }

        (true, next)
    }

    fn place_of(&self, flow_id: &str) -> Option<usize> {
        self.flows.iter().position(|(flow, _)| flow.id == flow_id)
    }

    fn stored(&self, id: i32) -> Option<usize> {
        self.signals
            .iter()
            .position(|stored| stored.signal.id == id)
    }

    /// Changes a case, or opens one. Returns its place.
    fn save(
        &mut self,
        key: &Key,
        subject: &Subject,
        case: Option<usize>,
        change: &CaseChange,
        counted: Vec<WeightedSignal>,
        is_unread: bool,
    ) -> usize {
        let place = case.unwrap_or_else(|| {
            self.done.cases.push(SimulatedCase {
                flow_name: self.flows[key.0].0.name.clone(),
                subject: subject.clone(),
                state: OpenCase::default(),
                status: "waiting",
                is_unread: false,
                actions: Vec::new(),
            });
            self.done.cases.len() - 1
        });

        let case = &mut self.done.cases[place];
        let state = &mut case.state;
        state.peak_score = change.peak_score;
        state.alerted_band = change.alerted_band;
        state.level_score = change.level_score;
        state.held_level = change.held_level;
        state.waits_for_review = change.waits_for_review;
        state.is_escalated |= change.escalates;
        state.signals.extend(counted);
        case.is_unread |= is_unread;

        if let Some(decision) = &change.decision {
            case.is_unread |= decision.is_unread;

            if decision.replaces_proposals {
                case.actions.retain(|action| !action.is_proposed);
            }

            if decision.approved.is_some() {
                for action in &mut case.actions {
                    action.is_proposed = false;
                }
            }

            for action in &decision.actions {
                let params = action_params(&action.step);
                let text = |name: &str| params[name].as_str();
                let kind = json!(action.step);
                let what = match kind["type"].as_str().unwrap_or_default() {
                    "Infraction" => {
                        let parts = [text("action"), text("duration")];
                        parts
                            .into_iter()
                            .flatten()
                            .collect::<Vec<_>>()
                            .join(" for ")
                    }
                    "DeleteContent" => "Delete messages".to_owned(),
                    "AskJev" => {
                        let signal = text("signal").unwrap_or_default();
                        case.state.asked.push(signal.to_owned());
                        format!("Ask Jev about {signal}")
                    }
                    other => other.to_owned(),
                };

                case.actions.push(SimulatedAction {
                    what,
                    is_proposed: action.is_proposed,
                });
            }
        }

        if change.closes.is_some() {
            let decision = change.decision.as_ref();
            let is_closing = decision.is_some_and(|decision| decision.is_closing);
            case.status = if is_closing { "closed" } else { "acted" };
            self.open.shift_remove(key);
        } else {
            self.open.insert(key.clone(), place);
        }

        place
    }

    /// Moves a case to another flow, unless that one doesn't take it. Then its level is held.
    fn route(
        &mut self,
        case: usize,
        key: &Key,
        subject: &Subject,
        now: i64,
        target: &str,
    ) -> Vec<(usize, Subject)> {
        let state = &self.done.cases[case].state;
        if let Some(target) = self.place_of(target) {
            let signals = state
                .signals
                .iter()
                .filter(|signal| !self.used[target].contains(&signal.id));
            let signals: Vec<_> = signals
                .filter_map(|signal| self.stored(signal.id))
                .map(|index| self.signals[index].signal.clone())
                .collect();
            let must_wait = state.waits_for_review;

            if !signals.is_empty() {
                let moving = Moving { signals, must_wait };
                let (is_taken, next) = self.evaluate(target, subject, now, Some(moving));
                if is_taken {
                    let case = &mut self.done.cases[case];
                    case.actions.retain(|action| !action.is_proposed);
                    case.status = "moved";
                    self.open.shift_remove(key);
                    return next;
                }
            }
        }

        let state = &mut self.done.cases[case].state;
        state.held_level = Some(state.level_score);

        Vec::new()
    }
}

fn key(flow: usize, subject: &Subject) -> Key {
    (flow, subject.kind, subject.id.clone())
}

#[cfg(test)]
mod tests {
    use repaint_config::{
        detection::{MESSAGE_REPORT, SignalContext, Source},
        tiers::Tier,
    };

    use super::*;

    fn signal(id: i32, member: &str, at: i64) -> (WeightedSignal, Subject) {
        let signal = WeightedSignal {
            id,
            kind: "plugin:test:strong".to_owned(),
            source: Source::Plugin,
            confidence: 1.0,
            fallback: false,
            expires_at: at + 1_000_000,
            is_answer: false,
            weight: 0,
            context: Some(SignalContext {
                member_id: Some(member.to_owned()),
                channel_id: None,
                observed_at: at,
                facts: None,
            }),
        };

        let subject = Subject {
            kind: SubjectKind::Member,
            id: member.to_owned(),
            member_id: Some(member.to_owned()),
        };
        (signal, subject)
    }

    fn settings(flows: Value) -> Detection {
        let flows = json!({
            "flows": flows,
            "report_signals": true,
            "signals": { "repaint.report.message": { "weight": 100 } },
        });
        Detection::read(flows).unwrap_or_else(|issues| panic!("{issues:?}"))
    }

    fn run(flows: Value, mut signals: Vec<(WeightedSignal, Subject)>) -> Simulated {
        for (signal, _) in &mut signals {
            signal.kind = MESSAGE_REPORT.kind.to_owned();
            signal.source = Source::Report;
        }

        simulate(
            &settings(flows),
            &ServerLimits::new(Tier::Swatch, []),
            signals,
        )
    }

    #[test]
    fn opens_cases_and_acts() {
        let flows = json!([{
            "id": "first", "name": "First", "listens": { "sources": ["Report"] },
            "levels": [{
                "min_score": 200, "review": "automatic",
                "steps": [{ "type": "Infraction", "action": "Mute", "duration": "1h" }],
            }],
        }]);

        let done = run(
            flows,
            vec![signal(2, "b", 2), signal(3, "a", 3), signal(1, "a", 1)],
        );
        let seen: Vec<_> = done
            .cases
            .iter()
            .map(|case| (&*case.subject.id, case.status))
            .collect();
        assert_eq!(seen, [("a", "acted"), ("b", "waiting")]);
        assert_eq!(done.cases[0].describe_actions(), ["Mute for 1h"]);
    }

    #[test]
    fn passes_signals_and_cases_on() {
        let target =
            json!({ "id": "target", "name": "Target", "listens": { "sources": ["Risk"] } });
        let passes_signals = json!([{
            "id": "first", "name": "First", "listens": { "sources": ["Report"] },
            "on_signal": [{ "type": "Route", "flow": "target" }],
        }, target]);
        let done = run(passes_signals, vec![signal(1, "a", 1)]);
        assert_eq!((done.routed, done.cases.len()), (1, 1));
        assert_eq!(done.cases[0].flow_name, "Target");

        let passes_cases = json!([{
            "id": "first", "name": "First", "listens": { "sources": ["Report"] },
            "levels": [{ "min_score": 100, "steps": [{ "type": "Route", "flow": "target" }] }],
        }, target]);
        let done = run(passes_cases, vec![signal(1, "a", 1)]);
        let seen: Vec<_> = done
            .cases
            .iter()
            .map(|case| (&*case.flow_name, case.status))
            .collect();
        assert_eq!(seen, [("First", "moved"), ("Target", "waiting")]);
    }
}
