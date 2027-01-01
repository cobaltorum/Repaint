//! AI Auto Moderation: signals about members and messages, the cases that flows make of them, and
//! what's done about those.

/// Changes a server's cases in a transaction. A lock keeps others from changing them at the same
/// time, so there's never a second open case about something, or one more than the plan allows.
///
/// This is a macro since the compiler can't tell that a generic async closure's future may move
/// between threads.
macro_rules! change_cases {
    ($app:expr, $settings:expr, |$work:ident| $body:block) => {{
        use diesel_async::AsyncConnection as _;

        let (app, settings) = ($app, $settings);
        let mut connection = app.database.get().await?;
        let changed = connection
            .transaction(async |connection| {
                let key = format!("detection:{}", settings.id);
                $crate::lib::utils::lock_key(connection, &key).await?;
                let context = $crate::lib::detection::Context::new(settings);
                let mut work =
                    $crate::lib::detection::cases::Work::begin(connection, &context).await?;
                let result = {
                    let $work = &mut work;
                    $crate::lib::detection::queries(async { $body }).await?
                };
                let dropped = work.finish().await?;
                Ok::<_, diesel::result::Error>((result, dropped))
            })
            .await;
        match changed {
            Ok((result, dropped)) => {
                if dropped > 0 {
                    app.report_dropped_notices(settings.id);
                }
                Ok(result)
            }
            Err(error) => Err($crate::lib::handling::Failure::from(error)),
        }
    }};
}

mod cases;
mod skips;
mod store;
mod upkeep;

use std::sync::Arc;

use jiff::Timestamp;
use repaint_config::{
    detection::{CaseSubject, Detection, Flow, KnownKind},
    tiers::{Limit, ServerLimits},
};

use crate::lib::{settings::GuildSettings, utils::GuildId};

pub use cases::{Actor, Case, CaseResult, MoveRefusal};
pub use skips::SkippedMessage;
pub use store::{
    CaseDetail, Confirmation, FlagResult, MoveResult, NewGap, NewSignal, Observation, Producer,
    ReviewResult, SignalResult, Submission,
};

/// Tells the compiler how the steps of a change fail.
fn queries<T, Work: Future<Output = diesel::QueryResult<T>>>(work: Work) -> Work {
    work
}

/// What changes to a server's cases go by.
pub struct Context {
    pub guild: GuildId,
    /// The same, as it's saved.
    pub guild_id: String,
    pub settings: Arc<GuildSettings>,
    pub now: Timestamp,
}

impl Context {
    pub fn new(settings: &Arc<GuildSettings>) -> Self {
        Self {
            guild: settings.id,
            guild_id: settings.id.to_string(),
            settings: Arc::clone(settings),
            now: Timestamp::now(),
        }
    }

    pub fn detection(&self) -> &Detection {
        &self.settings.data.detection
    }

    pub fn limits(&self) -> &ServerLimits {
        &self.settings.plan.limits
    }

    pub fn limit(&self, limit: Limit) -> i64 {
        self.settings.limit(limit)
    }

    /// Gets a flow, whether it runs or not.
    pub fn flow(&self, id: &str) -> Option<&Flow> {
        self.detection().flows.iter().find(|flow| flow.id == id)
    }

    pub fn running_flows(&self) -> impl Iterator<Item = &Flow> {
        let limit = self.limit(Limit::DetectionFlows) as usize;
        self.detection().running_flows(limit)
    }

    pub fn running_flow(&self, id: &str) -> Option<&Flow> {
        self.running_flows().find(|flow| flow.id == id)
    }

    pub fn known_kind(&self, kind: &str) -> Option<KnownKind> {
        self.detection().known_kind(kind, self.limits())
    }

    /// What a case's flow gathers by. One whose flow is gone gathered by member, as most do.
    pub fn case_subject(&self, case: &Case) -> CaseSubject {
        let flow = self.flow(&case.flow_id);
        flow.map_or(CaseSubject::Member, |flow| flow.case_subject)
    }
}
