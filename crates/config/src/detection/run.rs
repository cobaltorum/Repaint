//! Runs a flow's steps over what's already known. Nothing is fetched or changed, so a test run
//! gives the same answer as the real thing.

use std::collections::HashSet;

use indexmap::IndexSet;
use repaint_responses::Object;
use serde_json::Value;

use super::plan::PlannedStep;
use super::steps::FlowStep;
use crate::expressions::{Expression, Outside, is_truthy};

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
