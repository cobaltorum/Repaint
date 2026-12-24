//! Runs compiled rules on threads of their own, for Node-API.
//!
//! JavaScript only queues work and is called back with the answers, so inspections use every core
//! while the event loop carries on. Each guild's rules stay on one thread, which keeps their spam
//! windows and cooldowns in order.

use crossbeam_channel::{Receiver, Sender};
use napi::{
    Result, Status,
    bindgen_prelude::Function,
    threadsafe_function::{ThreadsafeFunction, ThreadsafeFunctionCallMode},
};
use napi_derive::napi;
use std::{
    panic::{AssertUnwindSafe, catch_unwind},
    sync::{
        Arc, Mutex, MutexGuard, PoisonError,
        atomic::{AtomicU32, AtomicUsize, Ordering},
    },
    thread,
    time::{Duration, Instant},
};

use crate::{AutomodEngine, AutomodInspection, AutomodMessageInput};

/// The most jobs waiting on one thread.
const QUEUE_CAPACITY: usize = 1_024;

/// The most inspections one guild may have waiting or running, so a busy one can't fill a thread.
const GUILD_CAPACITY: usize = 32;

/// How long an inspection may wait and run.
const INSPECTION_BUDGET: Duration = Duration::from_secs(1);

// What went wrong, as AutomodError's codes in index.d.ts.
const INVALID: &str = "invalid";
const OVERLOADED: &str = "overloaded";
const FAILED: &str = "failed";

/// How one job went. Only the fields it asks for are set.
#[napi(object)]
#[derive(Default)]
pub struct Answer {
    pub id: u32,
    pub code: Option<String>,
    pub error: Option<String>,
    pub memory_usage: Option<f64>,
    pub inspection: Option<AutomodInspection>,
}

/// What the threads have done since they started, and what's waiting on them.
#[napi(object)]
pub struct Stats {
    pub inspected_messages: f64,
    pub matched_rules: f64,
    pub failed_inspections: f64,
    pub rejected_inspections: f64,
    pub loaded_guilds: u32,
    pub thread_count: u32,
    pub queued: u32,
    pub queue_capacity: u32,
}

/// Counts shared by the threads and JavaScript.
#[derive(Default)]
struct Counts {
    inspected: AtomicUsize,
    matched: AtomicUsize,
    failed: AtomicUsize,
    rejected: AtomicUsize,
    loaded: AtomicU32,
}

/// Wakes JavaScript from a thread. Weak, so waiting threads don't keep the process running.
type Wake = ThreadsafeFunction<(), (), Vec<Answer>, Status, false, true>;

/// Hands answers to JavaScript, as many at a time as are ready when it gets to them. Nothing bounds
/// them but the jobs' own limits, so an answer is never dropped.
struct Answers {
    ready: Arc<Mutex<Vec<Answer>>>,
    wake: Wake,
}

impl Answers {
    fn send(&self, answer: Answer) {
        let is_first = {
            let mut ready = lock(&self.ready);
            ready.push(answer);
            ready.len() == 1
        };

        // Whoever was first already woke it, and it takes everything that's ready.
        if is_first {
            self.wake.call((), ThreadsafeFunctionCallMode::NonBlocking);
        }
    }
}

/// One guild's rules, shared by JavaScript and the jobs still using them.
struct Rules {
    /// Empty until compiled, and after a panic leaves them in an unknown state.
    engine: Mutex<Option<AutomodEngine>>,
    pending: AtomicUsize,
    counts: Arc<Counts>,
}

impl Rules {
    /// Replaces the rules, keeping count of the guilds that have any.
    fn set(&self, engine: Option<AutomodEngine>) {
        let is_loaded = engine.is_some();
        let previous = std::mem::replace(&mut *lock(&self.engine), engine);

        match (previous.is_some(), is_loaded) {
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
        self.set(None);
    }
}

/// Work for the thread that a guild's rules are on.
struct Job {
    id: u32,
    rules: Arc<Rules>,
    task: Task,
}

enum Task {
    Compile(String),
    Inspect {
        message: Box<AutomodMessageInput>,
        deadline: Instant,
    },
}

/// The threads that compile rules and inspect messages.
#[napi]
pub struct Threads {
    queues: Vec<Sender<Job>>,
    next: AtomicUsize,
    counts: Arc<Counts>,
}

#[napi]
impl Threads {
    /// Starts the threads: one for each core the process may use, unless told how many.
    #[napi(constructor)]
    pub fn new(on_answers: Function<Vec<Answer>, ()>, thread_count: Option<u32>) -> Result<Self> {
        let ready = Arc::new(Mutex::new(Vec::new()));
        let taken = Arc::clone(&ready);
        let answers = Arc::new(Answers {
            ready,
            wake: on_answers
                .build_threadsafe_function::<()>()
                .callee_handled::<false>()
                .weak::<true>()
                .build_callback(move |_| Ok(std::mem::take(&mut *lock(&taken))))?,
        });
        let counts = Arc::new(Counts::default());
        let count = thread_count
            .map(|count| count as usize)
            .unwrap_or_else(|| thread::available_parallelism().map_or(1, usize::from))
            .clamp(1, 64);
        let mut queues = Vec::with_capacity(count);

        for index in 0..count {
            let (sender, receiver) = crossbeam_channel::bounded(QUEUE_CAPACITY);
            let answers = Arc::clone(&answers);
            thread::Builder::new()
                .name(format!("automod-{index}"))
                .spawn(move || run_jobs(receiver, answers))
                .map_err(|error| napi::Error::from_reason(error.to_string()))?;
            queues.push(sender);
        }

        Ok(Self {
            queues,
            next: AtomicUsize::new(0),
            counts,
        })
    }

    /// Starts compiling a guild's rules on the next thread in turn. Returns nothing when that
    /// thread's queue is full.
    #[napi]
    pub fn compile(&self, id: u32, config: String) -> Option<CompiledRules> {
        let index = self.next.fetch_add(1, Ordering::Relaxed) % self.queues.len();
        let compiled = CompiledRules {
            queue: self.queues[index].clone(),
            rules: Arc::new(Rules {
                engine: Mutex::new(None),
                pending: AtomicUsize::new(0),
                counts: Arc::clone(&self.counts),
            }),
        };

        compiled.send(id, Task::Compile(config)).then_some(compiled)
    }

    /// What the threads have done, and what's waiting on them.
    #[napi]
    pub fn stats(&self) -> Stats {
        Stats {
            inspected_messages: self.counts.inspected.load(Ordering::Relaxed) as f64,
            matched_rules: self.counts.matched.load(Ordering::Relaxed) as f64,
            failed_inspections: self.counts.failed.load(Ordering::Relaxed) as f64,
            rejected_inspections: self.counts.rejected.load(Ordering::Relaxed) as f64,
            loaded_guilds: self.counts.loaded.load(Ordering::Relaxed),
            thread_count: self.queues.len() as u32,
            queued: self.queues.iter().map(|queue| queue.len() as u32).sum(),
            queue_capacity: (self.queues.len() * QUEUE_CAPACITY) as u32,
        }
    }
}

/// A guild's rules and the queue of the thread they're on. They're freed once JavaScript lets go
/// of this and their last job ends.
#[napi]
pub struct CompiledRules {
    queue: Sender<Job>,
    rules: Arc<Rules>,
}

#[napi]
impl CompiledRules {
    /// Starts inspecting a message. Returns whether there was room for it.
    #[napi]
    pub fn inspect(&self, id: u32, message: AutomodMessageInput) -> Result<bool> {
        if !message.timestamp.is_finite()
            || message.content.len() > 32_004
            || message.content.encode_utf16().count() > 8_001
            || message.role_ids.len() > 1_024
        {
            return Err(napi::Error::new(
                Status::InvalidArg,
                "The message is larger than Discord allows, or its timestamp isn't a number.",
            ));
        }

        // Only JavaScript's thread adds to this, so nothing slips in between.
        let has_room = self.rules.pending.load(Ordering::Acquire) < GUILD_CAPACITY && {
            self.rules.pending.fetch_add(1, Ordering::AcqRel);
            let is_queued = self.send(
                id,
                Task::Inspect {
                    message: Box::new(message),
                    deadline: Instant::now() + INSPECTION_BUDGET,
                },
            );
            if !is_queued {
                self.rules.pending.fetch_sub(1, Ordering::AcqRel);
            }
            is_queued
        };

        if !has_room {
            self.rules.counts.rejected.fetch_add(1, Ordering::Relaxed);
        }

        Ok(has_room)
    }

    /// Queues a task without ever waiting for room.
    fn send(&self, id: u32, task: Task) -> bool {
        self.queue
            .try_send(Job {
                id,
                rules: Arc::clone(&self.rules),
                task,
            })
            .is_ok()
    }
}

/// Runs one thread's jobs until JavaScript lets go of every queue to it.
fn run_jobs(receiver: Receiver<Job>, answers: Arc<Answers>) {
    while let Ok(Job { id, rules, task }) = receiver.recv() {
        let is_inspection = matches!(task, Task::Inspect { .. });
        // A panic would otherwise end the thread, and every guild on it with it.
        let result =
            catch_unwind(AssertUnwindSafe(|| run_task(&rules, task))).unwrap_or_else(|_| {
                rules.set(None);
                Err((FAILED, "The automod engine failed.".to_owned()))
            });

        if is_inspection {
            if result.is_err() {
                rules.counts.failed.fetch_add(1, Ordering::Relaxed);
            }
            // Before the answer, so the guild's next message finds the room this one left.
            rules.pending.fetch_sub(1, Ordering::AcqRel);
        }

        let mut answer = result.unwrap_or_else(|(code, error)| Answer {
            code: Some(code.to_owned()),
            error: Some(error),
            ..Answer::default()
        });
        answer.id = id;
        answers.send(answer);
    }
}

/// Compiles a guild's rules or inspects a message with them.
fn run_task(rules: &Rules, task: Task) -> std::result::Result<Answer, (&'static str, String)> {
    match task {
        Task::Compile(config) => {
            let engine = AutomodEngine::new(config).map_err(|error| (INVALID, error))?;
            let memory_usage = engine.memory_usage() as f64;
            rules.set(Some(engine));

            Ok(Answer {
                memory_usage: Some(memory_usage),
                ..Answer::default()
            })
        }
        Task::Inspect { message, deadline } => {
            let expired = || (OVERLOADED, "The inspection took too long.".to_owned());
            if Instant::now() >= deadline {
                return Err(expired());
            }

            let inspection = lock(&rules.engine)
                .as_mut()
                .ok_or_else(|| (FAILED, "The rules aren't loaded.".to_owned()))?
                .inspect(*message);
            if Instant::now() >= deadline {
                return Err(expired());
            }

            let counts = &rules.counts;
            if !inspection.limited_rule_indexes.is_empty() {
                counts.failed.fetch_add(1, Ordering::Relaxed);
            }
            counts.inspected.fetch_add(1, Ordering::Relaxed);
            counts
                .matched
                .fetch_add(inspection.matches.len(), Ordering::Relaxed);

            Ok(Answer {
                inspection: Some(inspection),
                ..Answer::default()
            })
        }
    }
}

/// Locks a mutex even after a panic: rules that panicked are thrown away, never used again.
fn lock<Value>(mutex: &Mutex<Value>) -> MutexGuard<'_, Value> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}
