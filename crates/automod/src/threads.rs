//! Runs compiled rules on threads of their own.
//!
//! Inspections use every core while the rest of the program carries on. Each guild's rules stay on
//! one thread, which keeps their spam windows and cooldowns in order.

use std::{
    fmt,
    future::Future,
    io,
    panic::{AssertUnwindSafe, catch_unwind},
    pin::Pin,
    sync::{
        Arc, Mutex, MutexGuard, OnceLock, PoisonError,
        atomic::{AtomicUsize, Ordering},
    },
    task::{Context, Poll},
    thread,
    time::{Duration, Instant},
};

use crossbeam_channel::{Receiver, Sender};
use tokio::sync::oneshot;

use crate::{AutomodEngine, AutomodInspection, AutomodMessageInput};

/// The most jobs waiting on one thread.
const QUEUE_CAPACITY: usize = 1_024;

/// The most inspections one guild may have waiting or running, so a busy one can't fill a thread.
const GUILD_CAPACITY: usize = 32;

/// How long an inspection may wait and run.
const INSPECTION_BUDGET: Duration = Duration::from_secs(1);

/// What the engine couldn't do, and why.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum AutomodError {
    /// The rules can never be compiled, or the message breaks Discord's own limits.
    Invalid(String),
    /// Too much is waiting. The same call can work later.
    Overloaded(&'static str),
    /// The engine lost these rules. Compiling them again brings them back.
    Failed(&'static str),
}

impl fmt::Display for AutomodError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Invalid(message) => formatter.write_str(message),
            Self::Overloaded(message) | Self::Failed(message) => formatter.write_str(message),
        }
    }
}

impl std::error::Error for AutomodError {}

const TOO_MANY_WAITING: AutomodError = AutomodError::Overloaded("Too many messages are waiting.");
const TOOK_TOO_LONG: AutomodError = AutomodError::Overloaded("The inspection took too long.");
const NOT_LOADED: AutomodError = AutomodError::Failed("The rules aren't loaded.");
const PANICKED: AutomodError = AutomodError::Failed("The automod engine failed.");

/// What the threads have done since they started, and what's waiting on them.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Stats {
    pub inspected_messages: usize,
    pub matched_rules: usize,
    pub failed_inspections: usize,
    pub rejected_inspections: usize,
    pub loaded_guilds: usize,
    pub thread_count: usize,
    pub queued: usize,
    pub queue_capacity: usize,
}

/// Counts shared by the threads.
#[derive(Default)]
struct Counts {
    inspected: AtomicUsize,
    matched: AtomicUsize,
    failed: AtomicUsize,
    rejected: AtomicUsize,
    loaded: AtomicUsize,
}

/// One guild's rules, shared by their owner and the jobs still using them.
struct Rules {
    /// Why there are no rules, before they're compiled or once they can't be used.
    engine: Mutex<Result<AutomodEngine, AutomodError>>,
    /// When compiling ended. Messages that waited for it get their whole budget afterwards.
    compiled_at: OnceLock<Instant>,
    pending: AtomicUsize,
    counts: Arc<Counts>,
}

impl Rules {
    /// Replaces the rules, keeping count of the guilds that have any.
    fn set(&self, engine: Result<AutomodEngine, AutomodError>) {
        let is_loaded = engine.is_ok();
        let previous = std::mem::replace(&mut *lock(&self.engine), engine);

        match (previous.is_ok(), is_loaded) {
            (false, true) => {
                self.counts.loaded.fetch_add(1, Ordering::Relaxed);
            }
            (true, false) => {
                self.counts.loaded.fetch_sub(1, Ordering::Relaxed);
            }
            _ => {}
        }
    }
}

impl Drop for Rules {
    fn drop(&mut self) {
        self.set(Err(NOT_LOADED));
    }
}

/// Work for the thread that a guild's rules are on.
struct Job {
    rules: Arc<Rules>,
    task: Task,
}

enum Task {
    Compile(String),
    Inspect {
        message: Box<AutomodMessageInput>,
        queued_at: Instant,
        answer: oneshot::Sender<Result<AutomodInspection, AutomodError>>,
    },
}

/// The threads that compile rules and inspect messages. They end once this and every guild's
/// rules are dropped.
pub struct Threads {
    queues: Vec<Sender<Job>>,
    next: AtomicUsize,
    counts: Arc<Counts>,
}

impl Threads {
    /// Starts the threads: one for each core the process may use, unless told how many.
    ///
    /// # Errors
    ///
    /// Returns an error when the system can't start a thread.
    pub fn start(count: Option<usize>) -> io::Result<Self> {
        let count = count
            .unwrap_or_else(|| thread::available_parallelism().map_or(1, usize::from))
            .clamp(1, 64);
        let mut queues = Vec::with_capacity(count);

        for index in 0..count {
            let (sender, receiver) = crossbeam_channel::bounded(QUEUE_CAPACITY);
            thread::Builder::new()
                .name(format!("automod-{index}"))
                .spawn(move || run_jobs(receiver))?;
            queues.push(sender);
        }

        Ok(Self {
            queues,
            next: AtomicUsize::new(0),
            counts: Arc::new(Counts::default()),
        })
    }

    /// Starts compiling a guild's rules on the next thread in turn. Messages can be inspected
    /// right away: they wait behind the compilation, in order. If the rules turn out to be
    /// invalid, every inspection says so.
    ///
    /// # Errors
    ///
    /// Returns an error when that thread has no room.
    pub fn compile(&self, config: String) -> Result<CompiledRules, AutomodError> {
        let index = self.next.fetch_add(1, Ordering::Relaxed) % self.queues.len();
        let compiled = CompiledRules {
            queue: self.queues[index].clone(),
            rules: Arc::new(Rules {
                engine: Mutex::new(Err(NOT_LOADED)),
                compiled_at: OnceLock::new(),
                pending: AtomicUsize::new(0),
                counts: Arc::clone(&self.counts),
            }),
        };

        if compiled.send(Task::Compile(config)) {
            Ok(compiled)
        } else {
            Err(TOO_MANY_WAITING)
        }
    }

    /// What the threads have done, and what's waiting on them.
    pub fn stats(&self) -> Stats {
        Stats {
            inspected_messages: self.counts.inspected.load(Ordering::Relaxed),
            matched_rules: self.counts.matched.load(Ordering::Relaxed),
            failed_inspections: self.counts.failed.load(Ordering::Relaxed),
            rejected_inspections: self.counts.rejected.load(Ordering::Relaxed),
            loaded_guilds: self.counts.loaded.load(Ordering::Relaxed),
            thread_count: self.queues.len(),
            queued: self.queues.iter().map(Sender::len).sum(),
            queue_capacity: self.queues.len() * QUEUE_CAPACITY,
        }
    }
}

/// A guild's rules and the queue of the thread they're on. They're freed once this is dropped and
/// their last job ends.
pub struct CompiledRules {
    queue: Sender<Job>,
    rules: Arc<Rules>,
}

impl CompiledRules {
    /// Queues a message for inspection. It takes its place before this returns, so calls made in
    /// order are inspected in order, whenever their answers are awaited.
    ///
    /// # Errors
    ///
    /// Returns an error when the message is larger than Discord allows, or there's no room.
    pub fn inspect(&self, message: AutomodMessageInput) -> Result<Inspection, AutomodError> {
        if !message.timestamp.is_finite()
            || message.content.len() > 32_004
            || message.content.encode_utf16().count() > 8_001
            || message.role_ids.len() > 1_024
        {
            return Err(AutomodError::Invalid(
                "The message is larger than Discord allows, or its timestamp isn't a number."
                    .to_owned(),
            ));
        }

        let pending = &self.rules.pending;
        let (answer, receiver) = oneshot::channel();
        let has_room = if pending.fetch_add(1, Ordering::AcqRel) < GUILD_CAPACITY {
            self.send(Task::Inspect {
                message: Box::new(message),
                queued_at: Instant::now(),
                answer,
            })
        } else {
            false
        };

        if !has_room {
            pending.fetch_sub(1, Ordering::AcqRel);
            self.rules.counts.rejected.fetch_add(1, Ordering::Relaxed);
            return Err(TOO_MANY_WAITING);
        }

        Ok(Inspection(receiver))
    }

    /// Queues a task without ever waiting for room.
    fn send(&self, task: Task) -> bool {
        self.queue
            .try_send(Job {
                rules: Arc::clone(&self.rules),
                task,
            })
            .is_ok()
    }
}

/// A queued inspection. Await it for the answer; dropping it doesn't cancel the inspection.
#[derive(Debug)]
pub struct Inspection(oneshot::Receiver<Result<AutomodInspection, AutomodError>>);

impl Future for Inspection {
    type Output = Result<AutomodInspection, AutomodError>;

    fn poll(mut self: Pin<&mut Self>, context: &mut Context<'_>) -> Poll<Self::Output> {
        Pin::new(&mut self.0)
            .poll(context)
            .map(|answer| answer.unwrap_or(Err(PANICKED)))
    }
}

/// Runs one thread's jobs until every queue to it is dropped.
fn run_jobs(receiver: Receiver<Job>) {
    while let Ok(Job { rules, task }) = receiver.recv() {
        match task {
            Task::Compile(config) => {
                let engine = guarded(|| AutomodEngine::new(config).map_err(AutomodError::Invalid));
                rules.set(engine);
                let _ = rules.compiled_at.set(Instant::now());
            }
            Task::Inspect {
                message,
                queued_at,
                answer,
            } => {
                let result = guarded(|| inspect(&rules, *message, queued_at));

                if result.is_err() {
                    rules.counts.failed.fetch_add(1, Ordering::Relaxed);
                }

                // A panic leaves the rules in an unknown state, so they're never used again.
                if matches!(result, Err(PANICKED)) {
                    rules.set(Err(PANICKED));
                }

                // Before the answer, so the guild's next message finds the room this one left.
                rules.pending.fetch_sub(1, Ordering::AcqRel);
                let _ = answer.send(result);
            }
        }
    }
}

/// Runs work so a panic becomes an error. It would otherwise end the thread, and every guild on
/// it with it.
fn guarded<Value>(
    work: impl FnOnce() -> Result<Value, AutomodError>,
) -> Result<Value, AutomodError> {
    catch_unwind(AssertUnwindSafe(work)).unwrap_or(Err(PANICKED))
}

/// Inspects a message with a guild's rules, unless its time ran out.
fn inspect(
    rules: &Rules,
    message: AutomodMessageInput,
    queued_at: Instant,
) -> Result<AutomodInspection, AutomodError> {
    let started_at = rules
        .compiled_at
        .get()
        .map_or(queued_at, |&compiled_at| queued_at.max(compiled_at));
    let deadline = started_at + INSPECTION_BUDGET;

    if Instant::now() >= deadline {
        return Err(TOOK_TOO_LONG);
    }

    let inspection = lock(&rules.engine)
        .as_mut()
        .map_err(|error| error.clone())?
        .inspect(message);
    if Instant::now() >= deadline {
        return Err(TOOK_TOO_LONG);
    }

    let counts = &rules.counts;
    if !inspection.limited_rule_indexes.is_empty() {
        counts.failed.fetch_add(1, Ordering::Relaxed);
    }

    counts.inspected.fetch_add(1, Ordering::Relaxed);
    counts
        .matched
        .fetch_add(inspection.matches.len(), Ordering::Relaxed);

    Ok(inspection)
}

/// Locks a mutex even after a panic: rules that panicked are thrown away, never used again.
fn lock<Value>(mutex: &Mutex<Value>) -> MutexGuard<'_, Value> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

#[cfg(test)]
mod tests {
    use super::*;

    const RULES: &str = r#"{"enabled":true,"rules":[{"enabled":true,"priority":0,"match":"Any",
        "stop_processing":false,"affects_webhooks":false,"affects_administrators":false,
        "cooldown_ms":0,"scope":{"include_channels":[],"exclude_channels":[],"include_roles":[],
        "exclude_roles":[],"include_users":[],"exclude_users":[]},
        "triggers":[{"type":"MessageSpam","amount":3,"within_ms":60000}]}]}"#;

    fn message() -> AutomodMessageInput {
        AutomodMessageInput {
            content: "hello".into(),
            author_id: "1".into(),
            guild_id: "2".into(),
            channel_id: "3".into(),
            parent_channel_id: None,
            role_ids: Vec::new(),
            administrator: false,
            author_bot: false,
            webhook: false,
            mention_count: 0,
            role_mention_count: 0,
            mention_everyone: false,
            attachment_count: 0,
            embed_count: 0,
            timestamp: 1_000.0,
            is_edit: false,
        }
    }

    #[tokio::test]
    async fn inspects_in_order_without_waiting_for_the_compilation() {
        let threads = Threads::start(Some(2)).unwrap();
        let rules = threads.compile(RULES.to_owned()).unwrap();
        let queued: Vec<_> = (0..3).map(|_| rules.inspect(message()).unwrap()).collect();
        let mut matches = Vec::new();

        for inspection in queued {
            matches.push(inspection.await.unwrap().matches.len());
        }

        assert_eq!(matches, [0, 0, 1]);
        assert_eq!(threads.stats().inspected_messages, 3);
        assert_eq!(threads.stats().loaded_guilds, 1);

        drop(rules);

        while threads.stats().loaded_guilds > 0 {
            tokio::task::yield_now().await;
        }
    }

    #[tokio::test]
    async fn invalid_rules_answer_with_why() {
        let threads = Threads::start(Some(1)).unwrap();
        let rules = threads.compile("{}".to_owned()).unwrap();
        let result = rules.inspect(message()).unwrap().await;

        assert!(
            matches!(result, Err(AutomodError::Invalid(_))),
            "{result:?}"
        );
    }

    #[tokio::test]
    async fn one_guild_cant_fill_a_thread() {
        let threads = Threads::start(Some(1)).unwrap();
        let rules = threads.compile(RULES.to_owned()).unwrap();

        // Holding the rules keeps everything waiting.
        let held = lock(&rules.rules.engine);
        let queued: Vec<_> = (0..GUILD_CAPACITY)
            .map(|_| rules.inspect(message()).unwrap())
            .collect();

        assert_eq!(rules.inspect(message()).unwrap_err(), TOO_MANY_WAITING);
        assert_eq!(threads.stats().rejected_inspections, 1);
        drop(held);
        drop(queued);
    }

    #[test]
    fn refuses_messages_discord_never_sends() {
        let threads = Threads::start(Some(1)).unwrap();
        let rules = threads.compile(RULES.to_owned()).unwrap();
        let mut message = message();
        message.content = "a".repeat(8_002);

        assert!(matches!(
            rules.inspect(message),
            Err(AutomodError::Invalid(_))
        ));
    }
}
