//! Checks a flow's steps against the variables each can use, and gets them ready to run.

use std::{
    collections::{HashMap, HashSet},
    sync::{Arc, LazyLock},
};

use indexmap::{IndexMap, IndexSet};
use repaint_responses::{Object, VariableGroup};
use serde_json::Value;

use super::{Flow, FlowStep, MAX_FLOW_DEPTH, MAX_FLOW_STEPS};
use crate::{
    actions::{Variable, at, list_variable, or_empty, text_list_variable, variable},
    expressions::{Base, Expression, Outside, Type, is_truthy},
    rules::{Issue, Issues, PathPart, join},
};

/// A step that's ready to run.
#[derive(Clone, Debug)]
pub enum PlannedStep {
    If {
        condition: Expression,
        then: Vec<PlannedStep>,
        otherwise: Vec<PlannedStep>,
    },
    Switch {
        value: Expression,
        cases: Vec<(Vec<Value>, Vec<PlannedStep>)>,
        default: Vec<PlannedStep>,
    },
    SetVariable {
        /// Its full name, such as `vars.count`.
        name: String,
        value: Expression,
    },
    Stop,
    Ignore,
    Close,
    Escalate,
    Route(String),
    /// Something to do about the case.
    Act(FlowStep),
}

/// Where in a flow steps are.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Place {
    /// They run as a signal arrives.
    Arrival,
    Level,
    /// They run on a moderator's verdict.
    Verdict,
}

/// A Route step.
#[derive(Clone, Debug)]
pub struct Route {
    /// The flow it moves to.
    pub flow: String,
    pub place: Place,
    pub path: Vec<PathPart>,
}

/// What a flow's steps come down to.
#[derive(Debug, Default)]
pub struct Analysis {
    pub arrival: Vec<PlannedStep>,
    /// Each level's steps.
    pub levels: Vec<Vec<PlannedStep>>,
    pub confirmed: Vec<PlannedStep>,
    pub false_positive: Vec<PlannedStep>,
    pub issues: Vec<Issue>,
    /// The variables each step can use, by its path, and those that a step added to the end of a
    /// list could.
    pub scopes: IndexMap<String, Arc<VariableGroup>>,
    /// Every variable that a step reads.
    pub reads: HashSet<String>,
    pub routes: Vec<Route>,
}

impl Flow {
    pub fn analyze(&self) -> Analysis {
        let mut planner = Planner::default();
        let mut arriving = VariableGroup::clone(&SIGNAL_VARIABLES);
        arriving.extend(MEMBER_VARIABLES.clone());
        let mut reached = arriving.clone();
        reached.extend(CASE_VARIABLES.clone());
        let arriving = Arc::new(arriving);
        let reached = Arc::new(reached);

        let arrival = planner.list(
            &self.on_signal,
            Place::Arrival,
            &arriving,
            &at!["on_signal"],
        );

        let levels = self
            .levels
            .iter()
            .enumerate()
            .map(|(index, level)| {
                let path = at!["levels", index, "steps"];
                planner.list(&level.steps, Place::Level, &reached, &path)
            })
            .collect();

        let mut verdict = |steps: &[FlowStep], name: &str| {
            planner.list(steps, Place::Verdict, &reached, &at!["on_review", name])
        };
        let confirmed = verdict(&self.on_review.confirmed, "confirmed");
        let false_positive = verdict(&self.on_review.false_positive, "false_positive");

        Analysis {
            arrival,
            levels,
            confirmed,
            false_positive,
            issues: planner.issues.into_vec(),
            ..planner.found
        }
    }
}

/// What's known on one path through the steps.
#[derive(Clone)]
struct Known {
    /// Copied only when a step adds a variable.
    scope: Arc<VariableGroup>,
    /// The actions that may already have been taken.
    taken: HashSet<String>,
}

/// Where a step is.
struct Position<'p> {
    place: Place,
    path: &'p [PathPart],
    depth: usize,
}

struct Branch {
    steps: Vec<PlannedStep>,
    /// Whether every path through it stops.
    stops: bool,
    known: Known,
}

#[derive(Default)]
struct Planner {
    issues: Issues,
    found: Analysis,
    /// What each variable set by a step holds, which can't change halfway.
    kinds: HashMap<String, Base>,
    count: usize,
}

impl Planner {
    fn list(
        &mut self,
        steps: &[FlowStep],
        place: Place,
        scope: &Arc<VariableGroup>,
        path: &[PathPart],
    ) -> Vec<PlannedStep> {
        let known = Known {
            scope: scope.clone(),
            taken: HashSet::new(),
        };
        let position = Position {
            place,
            path,
            depth: 0,
        };
        self.steps(steps, &position, known).steps
    }

    fn steps(&mut self, steps: &[FlowStep], at: &Position<'_>, mut known: Known) -> Branch {
        if at.depth > MAX_FLOW_DEPTH {
            self.issues.add(
                at.path,
                format!("Steps can nest at most {MAX_FLOW_DEPTH} levels deep."),
            );
        }

        let mut planned = Vec::with_capacity(steps.len());
        let mut stops = false;
        for (index, step) in steps.iter().enumerate() {
            let path = [at.path, &at![index]].concat();
            if stops {
                self.issues.add(
                    path,
                    "This step never runs, because the steps stop before it.",
                );
                continue;
            }

            self.count += 1;

            if self.count == MAX_FLOW_STEPS + 1 {
                self.issues.add(
                    &path[..],
                    format!("A flow can have at most {MAX_FLOW_STEPS} steps."),
                );
            }

            self.found.scopes.insert(join(&path), known.scope.clone());

            let position = Position { path: &path, ..*at };
            let (step, ends) = self.step(step, &position, &mut known);
            planned.extend(step);
            stops = ends;
        }

        let end = [at.path, &at![steps.len()]].concat();
        self.found.scopes.insert(join(&end), known.scope.clone());

        Branch {
            steps: planned,
            stops,
            known,
        }
    }

    /// Plans one step, and says whether every path through it stops.
    fn step(
        &mut self,
        step: &FlowStep,
        at: &Position<'_>,
        known: &mut Known,
    ) -> (Option<PlannedStep>, bool) {
        let place = at.place;
        let path = at.path;
        match step {
            FlowStep::DeleteContent(_)
            | FlowStep::Infraction(_)
            | FlowStep::Notify(_)
            | FlowStep::Log(_)
            | FlowStep::AskJev(_) => {
                self.check_action(step, at, known);
                known.taken.insert(action_key(step));
                (Some(PlannedStep::Act(step.clone())), false)
            }
            FlowStep::Stop(_) => (Some(PlannedStep::Stop), true),
            FlowStep::Ignore(_) => {
                if place != Place::Arrival {
                    self.issues
                        .add(path, "Only a signal arriving can be ignored.");
                }
                (Some(PlannedStep::Ignore), true)
            }
            FlowStep::Escalate(_) => {
                if place != Place::Level {
                    self.issues
                        .add(path, "Only a case in a score level can be escalated.");
                } else if known.taken.contains("Escalate") {
                    self.issues
                        .add(path, "This path already escalates the case.");
                }

                known.taken.insert("Escalate".to_owned());
                (Some(PlannedStep::Escalate), false)
            }
            FlowStep::Close(_) => {
                if place != Place::Level {
                    self.issues
                        .add(path, "Only a case in a score level can be closed.");
                }
                self.check_leaving(path, known, "Closing a case");
                (Some(PlannedStep::Close), true)
            }
            FlowStep::Route(step) => {
                if place == Place::Verdict {
                    self.issues.add(path, "A reviewed case can't be moved.");
                } else {
                    if place == Place::Level {
                        self.check_leaving(path, known, "Moving a case");
                    }
                    self.found.routes.push(Route {
                        flow: step.flow.clone(),
                        place,
                        path: path.to_vec(),
                    });
                }

                (Some(PlannedStep::Route(step.flow.clone())), true)
            }
            FlowStep::SetVariable(step) => {
                let path = [path, &at!["value"]].concat();
                let Some(value) = self.expression(&step.value, &known.scope, &path) else {
                    return (None, false);
                };

                let name = format!("vars.{}", step.name);
                let earlier = self.kinds.insert(name.clone(), value.kind.base);
                if earlier.is_some_and(|earlier| earlier != value.kind.base) {
                    self.issues.add(
                        path,
                        format!("\"{}\" already holds a different kind of value.", step.name),
                    );
                }

                let (name, definition) = set_variable(name, value.kind);
                Arc::make_mut(&mut known.scope).insert(name.clone(), definition);

                (Some(PlannedStep::SetVariable { name, value }), false)
            }
            FlowStep::If(inner) => {
                let path = [path, &at!["condition"]].concat();
                let condition = self.expression(&inner.condition, &known.scope, &path);
                let (mut branches, stops) = self.branches(step, at, known);
                let otherwise = branches.pop().unwrap_or_default();
                let then = branches.pop().unwrap_or_default();
                let planned = condition.map(|condition| PlannedStep::If {
                    condition,
                    then,
                    otherwise,
                });

                (planned, stops)
            }
            FlowStep::Switch(inner) => {
                let path = [path, &at!["value"]].concat();
                let value = self.expression(&inner.value, &known.scope, &path);
                let (mut branches, stops) = self.branches(step, at, known);
                let default = branches.pop().unwrap_or_default();
                let values = inner.cases.iter().map(|case| case.values.clone());
                let planned = value.map(|value| PlannedStep::Switch {
                    value,
                    cases: values.zip(branches).collect(),
                    default,
                });

                (planned, stops)
            }
        }
    }

    /// Plans the steps inside a step. Each branch starts from what was known before it. What any
    /// of them that go on set may be empty afterwards, and what they did counts as done.
    fn branches(
        &mut self,
        step: &FlowStep,
        at: &Position<'_>,
        known: &mut Known,
    ) -> (Vec<Vec<PlannedStep>>, bool) {
        let planned: Vec<Branch> = step
            .branches()
            .into_iter()
            .map(|(path, steps)| {
                let position = Position {
                    path: &[at.path, &path].concat(),
                    depth: at.depth + 1,
                    place: at.place,
                };
                self.steps(steps, &position, known.clone())
            })
            .collect();

        let stops = planned.iter().all(|branch| branch.stops);
        for branch in planned.iter().filter(|branch| !branch.stops) {
            known.taken.extend(branch.known.taken.iter().cloned());

            // Most branches set nothing.
            if Arc::ptr_eq(&branch.known.scope, &known.scope) {
                continue;
            }

            for (name, definition) in branch.known.scope.iter() {
                if !known.scope.contains_key(name) {
                    Arc::make_mut(&mut known.scope).insert(name.clone(), or_empty(definition));
                }
            }
        }

        let steps = planned.into_iter().map(|branch| branch.steps).collect();

        (steps, stops)
    }

    fn expression(
        &mut self,
        source: &str,
        scope: &VariableGroup,
        path: &[PathPart],
    ) -> Option<Expression> {
        let resolve = |name: &str| scope.get(name).map(|found| Type::of_variable(found));
        match Expression::compile(source, resolve) {
            Ok(expression) => {
                let reads = expression.variables.iter().cloned();
                self.found.reads.extend(reads);
                Some(expression)
            }
            Err(error) => {
                self.issues.add(path, error.message);
                None
            }
        }
    }

    fn check_action(&mut self, step: &FlowStep, at: &Position<'_>, known: &Known) {
        let only_tells = matches!(step, FlowStep::Notify(_) | FlowStep::Log(_));
        let problem = match at.place {
            Place::Arrival => "Only score levels act. A signal arriving can't.",
            Place::Verdict if !only_tells => {
                "A verdict's steps only notify and log: what's done to a member belongs in a level, where moderators see it first."
            }
            _ if known.taken.contains(&action_key(step)) => {
                "A level can act in each way only once on any path through it."
            }
            _ => return,
        };

        self.issues.add(at.path, problem);
    }

    /// Checks that nothing was done to the member, or asked of a moderator, before a case ends or
    /// moves.
    fn check_leaving(&mut self, path: &[PathPart], known: &Known, doing: &str) {
        if known.taken.contains("DeleteContent") || known.taken.contains("Infraction") {
            self.issues.add(
                path,
                format!(
                    "{doing} does nothing to the member, so nothing may delete or punish before it."
                ),
            );
        }

        if known.taken.contains("Escalate") {
            self.issues
                .add(path, format!("{doing} can't follow escalating it."));
        }
    }
}

/// Tells actions apart. Each custom signal can be asked once.
fn action_key(step: &FlowStep) -> String {
    match step {
        FlowStep::AskJev(step) => format!("AskJev:{}", step.signal),
        _ => step.kind().to_owned(),
    }
}

fn set_variable(name: String, kind: Type) -> crate::actions::Variable {
    let description = "A value set by an earlier step.";
    let (name, definition) = match kind.base {
        Base::List | Base::Items => return text_list_variable(name, description),
        Base::Number => variable(name, description, 1),
        Base::Boolean => variable(name, description, true),
        Base::Text | Base::Empty => variable(name, description, "value"),
    };

    let definition = if kind.nullable {
        or_empty(&definition)
    } else {
        definition
    };

    (name, definition)
}

// Runs a flow's steps over what's already known. Nothing is fetched or changed, so a test run
// gives the same answer as the real thing.

/// What running a list of steps decided.
#[derive(Debug, Default)]
pub struct StepsOutcome<'s> {
    /// What to do about the case, in order.
    pub actions: Vec<&'s FlowStep>,
    /// The variables that a condition needed and nobody could tell.
    pub unread: IndexSet<String>,
    /// Whether to ignore the signal that arrived.
    pub is_ignored: bool,
    /// Whether to close the case, doing nothing to the member.
    pub is_closed: bool,
    /// Whether to leave the case to a moderator.
    pub is_escalated: bool,
    /// The flow to move the signal or case to.
    pub route: Option<&'s str>,
}

/// Runs steps. An If or Switch that needs a variable missing from `values` takes no branch.
pub fn run_steps<'s>(
    steps: &'s [PlannedStep],
    values: Object,
    outside: &mut Outside<'_>,
) -> StepsOutcome<'s> {
    let mut run = Run {
        known: values,
        unset: HashSet::new(),
        outcome: StepsOutcome::default(),
        outside,
    };
    run.steps(steps);
    run.outcome
}

struct Run<'s, 'o, 'r> {
    known: Object,
    /// Variables that depend on something nobody could tell.
    unset: HashSet<&'s str>,
    outcome: StepsOutcome<'s>,
    outside: &'o mut Outside<'r>,
}

impl<'s> Run<'s, '_, '_> {
    /// Runs steps until one of them stops, and says whether one did.
    fn steps(&mut self, steps: &'s [PlannedStep]) -> bool {
        steps.iter().any(|step| self.step(step))
    }

    fn step(&mut self, step: &'s PlannedStep) -> bool {
        match step {
            PlannedStep::Stop => return true,
            PlannedStep::Ignore => {
                self.outcome.is_ignored = true;
                return true;
            }
            PlannedStep::Close => {
                self.outcome.is_closed = true;
                return true;
            }
            PlannedStep::Route(flow) => {
                self.outcome.route = Some(flow);
                return true;
            }
            PlannedStep::Escalate => self.outcome.is_escalated = true,
            PlannedStep::Act(action) => self.outcome.actions.push(action),
            PlannedStep::SetVariable { name, value } => match self.evaluate(value) {
                Some(value) => {
                    self.unset.remove(name.as_str());
                    self.known.insert(name.clone(), value);
                }
                None => self.forget(name),
            },
            PlannedStep::If {
                condition,
                then,
                otherwise,
            } => match self.evaluate(condition) {
                Some(value) => return self.steps(if is_truthy(&value) { then } else { otherwise }),
                None => {
                    self.forget_within(then);
                    self.forget_within(otherwise);
                }
            },
            PlannedStep::Switch {
                value,
                cases,
                default,
            } => match self.evaluate(value) {
                Some(value) => {
                    let matching = cases
                        .iter()
                        .find(|(values, _)| values.iter().any(|other| is_equal(other, &value)));
                    return self.steps(matching.map_or(default, |(_, steps)| steps));
                }
                None => {
                    for (_, steps) in cases {
                        self.forget_within(steps);
                    }
                    self.forget_within(default);
                }
            },
        }

        false
    }

    /// Works out an expression, or notes what it's missing.
    fn evaluate(&mut self, expression: &Expression) -> Option<Value> {
        let mut is_missing = false;
        for name in &expression.variables {
            if self.known.contains_key(name) {
                continue;
            }

            // One that only a branch not taken sets is empty, rather than unknown.
            if name.starts_with("vars.") && !self.unset.contains(name.as_str()) {
                self.known.insert(name.clone(), Value::Null);
            } else {
                self.outcome.unread.insert(name.clone());
                is_missing = true;
            }
        }

        if is_missing {
            return None;
        }

        let value = expression.evaluate(&self.known, self.outside);
        if value.is_err() {
            // Such as a division by zero.
            let variables = expression.variables.iter().cloned();
            self.outcome.unread.extend(variables);
        }

        value.ok()
    }

    fn forget(&mut self, name: &'s str) {
        self.unset.insert(name);
        self.known.shift_remove(name);
    }

    /// Forgets what the steps of a branch that couldn't be chosen would have set.
    fn forget_within(&mut self, steps: &'s [PlannedStep]) {
        for step in steps {
            match step {
                PlannedStep::SetVariable { name, .. } => self.forget(name),
                PlannedStep::If {
                    then, otherwise, ..
                } => {
                    self.forget_within(then);
                    self.forget_within(otherwise);
                }
                PlannedStep::Switch { cases, default, .. } => {
                    for (_, steps) in cases {
                        self.forget_within(steps);
                    }
                    self.forget_within(default);
                }
                _ => {}
            }
        }
    }
}

/// Compares numbers by value, since 1 and 1.0 are the same setting.
fn is_equal(left: &Value, right: &Value) -> bool {
    match (left.as_f64(), right.as_f64()) {
        (Some(left), Some(right)) => left == right,
        _ => left == right,
    }
}

// What flows and scan conditions can read. It's never anything a member wrote: detection matches
// no text itself, and nothing built from a condition can quote them.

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
