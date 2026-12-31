//! One shard's queue: what happens to messages is saved in the order Discord sent it, and each
//! request from the core takes its place in the same queue. So when the core asks about a message
//! it just heard of, that message has always been saved.
//!
//! The queue lives in memory, but everything in it is in the shard's Redis stream too. When the
//! disk fails or the queue is full, saving goes on from the stream later.

use std::{collections::VecDeque, sync::Arc, time::Duration};

use redis::aio::ConnectionManager;
use repaint_service::{
    error, info,
    log::{self, Outage},
    warning,
};
use tokio::{
    sync::{mpsc, oneshot, watch},
    task::block_in_place,
    time::{self, Instant},
};

use crate::{
    messages::{
        events::{MessageEvent, parse_entry},
        stats::Stats,
        store::Store,
    },
    stream::{StreamId, read_between},
};

/// How long a shard waits before trying again after the disk or Redis fails.
const RETRY_DELAY: Duration = Duration::from_secs(1);

/// How long reading from the stream may take.
const READ_TIMEOUT: Duration = Duration::from_secs(30);

/// How often a shard that's catching up says how far it is.
const CATCH_UP_REPORT: Duration = Duration::from_secs(30);

type Work = Box<dyn FnOnce(&mut Store) + Send>;

/// What waits in a shard's queue.
enum Job {
    /// Something that happened to messages, and the stream entry that holds it.
    Save {
        /// The last entry queued before this one. When it wasn't saved, some are missing here.
        previous: StreamId,
        id: StreamId,
        event: Option<MessageEvent>,
    },
    Run {
        received: Instant,
        work: Work,
    },
}

/// Why a request wasn't answered.
#[derive(Debug, PartialEq, Eq)]
pub enum RequestError {
    /// The shard's queue is full.
    Overloaded,
    Failed(String),
}

/// Queues requests for a shard's messages.
#[derive(Clone)]
pub struct Requests {
    jobs: mpsc::Sender<Job>,
}

impl Requests {
    /// Whether the queue is more than half full.
    #[cfg(test)]
    pub fn is_busy(&self) -> bool {
        self.jobs.capacity() < self.jobs.max_capacity() / 2
    }

    /// Queues a request before returning, so requests made one after another run in that order.
    ///
    /// # Returns
    ///
    /// A future that waits for the answer.
    pub fn run<Answer, Asked>(
        &self,
        work: Asked,
    ) -> impl Future<Output = Result<Answer, RequestError>> + Send + use<Answer, Asked>
    where
        Answer: Send + 'static,
        Asked: FnOnce(&mut Store) -> Result<Answer, String> + Send + 'static,
    {
        let (job, answer) = request(work);
        let queued = self.jobs.try_send(job);

        async move {
            match queued {
                Err(mpsc::error::TrySendError::Full(_)) => Err(RequestError::Overloaded),
                _ => receive(answer).await,
            }
        }
    }

    /// Queues part of a longer job once there's room. Doing one part at a time lets everything
    /// else that's waiting go in between.
    pub async fn run_part<Answer: Send + 'static>(
        &self,
        work: impl FnOnce(&mut Store) -> Result<Answer, String> + Send + 'static,
    ) -> Result<Answer, RequestError> {
        let (job, answer) = request(work);
        let _ = self.jobs.send(job).await;

        receive(answer).await
    }
}

fn request<Answer: Send + 'static>(
    work: impl FnOnce(&mut Store) -> Result<Answer, String> + Send + 'static,
) -> (Job, oneshot::Receiver<Result<Answer, String>>) {
    let (sender, receiver) = oneshot::channel();
    let job = Job::Run {
        received: Instant::now(),
        work: Box::new(move |store| {
            let _ = sender.send(work(store));
        }),
    };

    (job, receiver)
}

async fn receive<Answer>(
    answer: oneshot::Receiver<Result<Answer, String>>,
) -> Result<Answer, RequestError> {
    match answer.await {
        Ok(answer) => answer.map_err(RequestError::Failed),
        Err(_) => Err(RequestError::Failed(
            "The shard's queue stopped.".to_owned(),
        )),
    }
}

/// Queues what Discord sends, in stream order.
pub struct Saves {
    jobs: mpsc::Sender<Job>,
    previous: StreamId,
    /// The newest entry that didn't fit in the queue.
    missed: watch::Sender<StreamId>,
}

impl Saves {
    /// Has everything up to an entry read from the stream, when what's in it isn't known here.
    pub fn miss(&mut self, id: StreamId) {
        if id > self.previous {
            self.previous = id;
            self.missed.send_replace(id);
        }
    }

    /// Queues what a stream entry changes. An entry that changes nothing can be left out, but one
    /// has to come now and then, so the saved position keeps up when nobody writes anything.
    pub fn push(&mut self, id: StreamId, event: Option<MessageEvent>) {
        let previous = self.previous;
        self.previous = id;

        // It's in the stream already, so a full queue only means reading it from there later.
        if self
            .jobs
            .try_send(Job::Save {
                previous,
                id,
                event,
            })
            .is_err()
        {
            self.missed.send_replace(id);
        }
    }
}

/// How a shard's queue works.
#[derive(Clone)]
pub struct Options {
    /// The most stream entries saved at once.
    pub batch_size: usize,
    /// How many jobs may wait.
    pub capacity: usize,
    /// How long requests wait for a shard that's catching up.
    pub patience: Duration,
}

/// Saves a shard's messages and answers requests about them.
pub struct Shard {
    pub id: u32,
    store: Store,
    redis: ConnectionManager,
    key: String,
    options: Options,
    stats: Arc<Stats>,
    jobs: mpsc::Receiver<Job>,
    missed: watch::Receiver<StreamId>,

    /// The last stream entry the saved messages cover.
    position: StreamId,
    /// The newest entry known to be in the stream.
    head: StreamId,
    /// Requests that wait until everything up to the head is saved.
    waiting: VecDeque<(Instant, Work)>,
    outage: Outage,
}

/// Work a shard is catching up on.
struct CatchUp {
    started: Instant,
    reported: Instant,
    entries: u64,
}

impl Shard {
    /// Makes a shard's queue.
    ///
    /// # Arguments
    ///
    /// * `position` - The last entry the stored messages cover.
    /// * `head` - The newest entry in the shard's stream. Whatever isn't saved up to it is read
    ///   from the stream first.
    pub fn new(
        id: u32,
        store: Store,
        (redis, key): (ConnectionManager, String),
        (position, head): (StreamId, StreamId),
        options: Options,
        stats: Arc<Stats>,
    ) -> (Self, Saves, Requests) {
        let (sender, jobs) = mpsc::channel(options.capacity);
        let (missed_sender, missed) = watch::channel(StreamId::default());
        let shard = Self {
            id,
            store,
            redis,
            key,
            options,
            stats,
            jobs,
            missed,
            position,
            head,
            waiting: VecDeque::new(),
            outage: Outage::default(),
        };
        let saves = Saves {
            jobs: sender.clone(),
            previous: head,
            missed: missed_sender,
        };

        (shard, saves, Requests { jobs: sender })
    }

    /// Runs until nothing more comes from Discord and the queue is empty.
    pub async fn run(mut self) {
        let mut jobs = Vec::new();
        loop {
            if !self.catch_up().await {
                return;
            }
            tokio::select! {
                biased;
                received = self.jobs.recv_many(&mut jobs, self.options.batch_size) => {
                    if received == 0 {
                        return;
                    }
                }
                missed = self.missed.changed() => match missed {
                    Ok(()) => continue,
                    Err(_) => return,
                }
            }
            // Requests queued after something was missed have to wait for it.
            self.head = self.head.max(*self.missed.borrow());
            self.work_through(&mut jobs);
        }
    }

    /// Does the jobs in order, saving as many at once as come one after another.
    fn work_through(&mut self, jobs: &mut Vec<Job>) {
        let mut events = Vec::new();
        let mut last = self.position;

        for job in jobs.drain(..) {
            match job {
                Job::Save {
                    previous,
                    id,
                    event,
                } => {
                    self.head = self.head.max(id);
                    if id <= last {
                        continue;
                    }
                    // Something before it wasn't saved, so this has to wait for that.
                    if previous > last {
                        continue;
                    }
                    last = id;
                    events.extend(event);
                }
                Job::Run { received, work } => {
                    if last > self.position {
                        self.save(&std::mem::take(&mut events), last);
                        last = self.position;
                    }
                    if self.position < self.head {
                        self.waiting.push_back((received, work));
                    } else {
                        self.answer(work);
                    }
                }
            }
        }

        if last > self.position {
            self.save(&events, last);
        }
    }

    /// Saves a batch, and moves the position past it when that works.
    fn save(&mut self, events: &[MessageEvent], last: StreamId) -> bool {
        // SQLite waits for the disk, so the runtime moves its other tasks elsewhere meanwhile.
        match block_in_place(|| self.store.apply_batch(events, last)) {
            Ok(count) => {
                let deletions: usize = events
                    .iter()
                    .map(|event| match event {
                        MessageEvent::Deleted { message_ids, .. } => message_ids.len(),
                        MessageEvent::Created(_) => 0,
                    })
                    .sum();

                self.position = last;
                self.report_recovery();
                Stats::add(&self.stats.discord_messages, count as u64);
                Stats::add(&self.stats.deletions, deletions as u64);
                true
            }
            Err(error) => {
                self.report_failure(&error);
                false
            }
        }
    }

    fn answer(&mut self, work: Work) {
        block_in_place(|| work(&mut self.store));
    }

    /// Saves what's missing from the stream, when something is. Requests wait for it, but only
    /// for so long.
    ///
    /// # Returns
    ///
    /// False when there's nothing left to do and never will be.
    async fn catch_up(&mut self) -> bool {
        let mut progress = CatchUp {
            started: Instant::now(),
            reported: Instant::now(),
            entries: 0,
        };
        let mut is_open = true;

        loop {
            self.head = self.head.max(*self.missed.borrow_and_update());
            if self.position >= self.head {
                break;
            }

            let is_working = self.catch_up_once(&mut progress).await;

            // Everything Discord sent meanwhile is in the stream, so only requests are kept.
            loop {
                match self.jobs.try_recv() {
                    Ok(Job::Save { id, .. }) => self.head = self.head.max(id),
                    Ok(Job::Run { received, work }) => {
                        Stats::add(&self.stats.waits, 1);
                        self.waiting.push_back((received, work));
                    }
                    Err(mpsc::error::TryRecvError::Empty) => break,
                    Err(mpsc::error::TryRecvError::Disconnected) => {
                        is_open = false;
                        break;
                    }
                }
            }
            while let Some((received, _)) = self.waiting.front()
                && received.elapsed() >= self.options.patience
                && self.position < self.head
            {
                Stats::add(&self.stats.timeouts, 1);
                if let Some((_, work)) = self.waiting.pop_front() {
                    self.answer(work);
                }
            }

            if !is_working {
                if !is_open || self.missed.has_changed().is_err() {
                    // Stopping: the rest is still in the stream.
                    return false;
                }
                time::sleep(RETRY_DELAY.min(self.options.patience.max(Duration::from_millis(50))))
                    .await;
            }
        }

        while let Some((_, work)) = self.waiting.pop_front() {
            self.answer(work);
        }
        if progress.entries > 0 {
            info!(
                "Shard {} caught up on {} in {}.",
                self.id,
                log::plural(progress.entries, "stream entry", "stream entries"),
                log::duration(progress.started.elapsed())
            );
        }
        true
    }

    /// Saves the next batch from the stream.
    async fn catch_up_once(&mut self, progress: &mut CatchUp) -> bool {
        let read = time::timeout(
            READ_TIMEOUT,
            read_between(
                &mut self.redis,
                &self.key,
                (self.position, self.head),
                self.options.batch_size,
            ),
        )
        .await;
        let entries = match read {
            Ok(Ok(entries)) => entries,
            Ok(Err(error)) => {
                self.report_failure(&error);
                return false;
            }
            Err(_) => {
                self.report_failure("reading the stream took too long");
                return false;
            }
        };

        // Nothing left up to the head means the stream was trimmed or emptied past it.
        let last = entries.last().map_or(self.head, |(id, _)| *id);
        let count = entries.len() as u64;
        let events: Vec<_> = entries
            .into_iter()
            .filter_map(|(id, data)| self.read_event(id, data))
            .collect();
        if !self.save(&events, last) {
            return false;
        }

        progress.entries += count;
        if progress.reported.elapsed() >= CATCH_UP_REPORT {
            progress.reported = Instant::now();
            info!(
                "Shard {} is still catching up: {} saved so far.",
                self.id,
                log::plural(progress.entries, "stream entry", "stream entries")
            );
        }
        true
    }

    fn read_event(&self, id: StreamId, data: Option<String>) -> Option<MessageEvent> {
        let parsed = data
            .ok_or_else(|| "it has no data field".to_owned())
            .and_then(|data| parse_entry(&data));

        parsed.unwrap_or_else(|problem| {
            if Stats::add(&self.stats.invalid_entries, 1) < log::LINES_PER_INTERVAL {
                warning!("Skipped shard {}'s stream entry {id}: {problem}.", self.id);
            }
            None
        })
    }

    fn report_failure(&mut self, problem: &str) {
        if let Some(progress) = self.outage.fail() {
            error!(
                "Shard {} can't save messages ({problem}); {progress}. Nothing is lost while the stream still holds them.",
                self.id
            );
        }
    }

    fn report_recovery(&mut self) {
        if let Some(lasted) = self.outage.recover() {
            info!(
                "Shard {} is saving messages again after {}.",
                self.id,
                log::duration(lasted)
            );
        }
    }
}
