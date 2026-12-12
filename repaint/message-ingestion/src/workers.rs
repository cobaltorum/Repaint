//! The SQLite threads.
//!
//! Each thread owns the shards whose ID modulo the thread count is its index, so a file is only
//! ever opened by one thread and its requests run in the order they were submitted.

use crossbeam_channel::{Receiver, Sender};
use std::{collections::HashMap, path::PathBuf, sync::Arc, thread};
use tokio::sync::oneshot;

use crate::store::ShardDatabase;

/// Work run on the thread that owns a shard.
type Job = Box<dyn FnOnce(&mut WorkerState) + Send>;

/// Why a request couldn't run.
#[derive(Debug, PartialEq, Eq)]
pub enum StoreError {
    /// The thread's queue is full.
    Overloaded,

    /// The request failed or the thread stopped.
    Failed(String),
}

/// What one SQLite thread holds.
pub struct WorkerState {
    /// The folder for the current shard count.
    directory: PathBuf,

    /// The shard files opened so far.
    shards: HashMap<u32, ShardDatabase>,

    /// Requeues work behind whatever is waiting, for long jobs that run in chunks.
    requeue: Sender<Job>,
}

impl WorkerState {
    /// Gets a shard's file, opening it the first time.
    ///
    /// # Errors
    ///
    /// Returns an error when the file can't be opened.
    pub fn shard(&mut self, shard_id: u32) -> Result<&mut ShardDatabase, String> {
        if !self.shards.contains_key(&shard_id) {
            let database = ShardDatabase::open(&self.path(shard_id))?;
            self.shards.insert(shard_id, database);
        }

        Ok(self
            .shards
            .get_mut(&shard_id)
            .expect("the shard was just opened"))
    }

    /// Checks whether a shard has a file, without creating one.
    pub fn has_shard(&self, shard_id: u32) -> bool {
        self.shards.contains_key(&shard_id) || self.path(shard_id).exists()
    }

    /// Runs work after the jobs already waiting on this thread.
    pub fn requeue(&self, job: impl FnOnce(&mut WorkerState) + Send + 'static) {
        let _ = self.requeue.send(Box::new(job));
    }

    fn path(&self, shard_id: u32) -> PathBuf {
        self.directory.join(format!("{shard_id}.db"))
    }
}

/// The SQLite threads and the shard count that routes requests to them.
#[derive(Clone)]
pub struct Store {
    workers: Arc<[Sender<Job>]>,
    queue_capacity: usize,
    shard_count: u32,
}

impl Store {
    /// Starts the threads. Files are opened on first use.
    pub fn start(
        directory: PathBuf,
        shard_count: u32,
        worker_count: usize,
        queue_capacity: usize,
    ) -> Self {
        let workers = (0..worker_count)
            .map(|index| {
                let (sender, receiver) = crossbeam_channel::unbounded::<Job>();
                let state = WorkerState {
                    directory: directory.clone(),
                    shards: HashMap::new(),
                    requeue: sender.clone(),
                };

                thread::Builder::new()
                    .name(format!("messages-{index}"))
                    .spawn(move || run(receiver, state))
                    .expect("failed to start a message store thread");

                sender
            })
            .collect();

        Self {
            workers,
            queue_capacity,
            shard_count,
        }
    }

    /// The application's total shard count.
    pub fn shard_count(&self) -> u32 {
        self.shard_count
    }

    /// The number of SQLite threads.
    pub fn worker_count(&self) -> usize {
        self.workers.len()
    }

    /// Gets the shard a guild belongs to, using Discord's sharding formula.
    pub fn shard_of(&self, guild_id: i64) -> u32 {
        ((guild_id as u64 >> 22) % u64::from(self.shard_count)) as u32
    }

    /// Queues a request from the bot on the shard's thread, unless that thread's queue is full.
    ///
    /// The request is queued before this returns, so requests submitted one after another run in
    /// that order.
    pub fn submit<Value: Send + 'static>(
        &self,
        shard_id: u32,
        work: impl FnOnce(&mut ShardDatabase) -> Result<Value, String> + Send + 'static,
    ) -> Reply<Value> {
        let worker = self.worker(shard_id);
        if worker.len() >= self.queue_capacity {
            return Reply::rejected();
        }

        self.queue(worker, move |state| work(state.shard(shard_id)?))
    }

    /// Queues internal work, such as a batch from the stream, which is never rejected.
    pub fn submit_internal<Value: Send + 'static>(
        &self,
        shard_id: u32,
        work: impl FnOnce(&mut ShardDatabase) -> Result<Value, String> + Send + 'static,
    ) -> Reply<Value> {
        self.queue(self.worker(shard_id), move |state| {
            work(state.shard(shard_id)?)
        })
    }

    /// Queues work that needs the whole thread, such as a chunked job that requeues itself.
    pub fn submit_to_worker<Value: Send + 'static>(
        &self,
        worker_index: usize,
        work: impl FnOnce(&mut WorkerState, oneshot::Sender<Result<Value, String>>) + Send + 'static,
    ) -> Reply<Value> {
        let worker = &self.workers[worker_index];
        if worker.len() >= self.queue_capacity {
            return Reply::rejected();
        }

        let (sender, receiver) = oneshot::channel();
        if worker
            .send(Box::new(move |state| work(state, sender)))
            .is_err()
        {
            return Reply::stopped();
        }

        Reply {
            receiver: Some(receiver),
        }
    }

    /// Gets the index of the thread that owns a shard.
    pub fn worker_of(&self, shard_id: u32) -> usize {
        shard_id as usize % self.workers.len()
    }

    /// Closes every file. Requests already queued finish first.
    pub async fn close(&self) {
        let closing: Vec<_> = (0..self.workers.len())
            .map(|index| {
                self.submit_to_worker(index, |state, reply| {
                    state.shards.clear();
                    let _ = reply.send(Ok(()));
                })
            })
            .collect();

        for reply in closing {
            let _ = reply.await;
        }
    }

    fn worker(&self, shard_id: u32) -> &Sender<Job> {
        &self.workers[self.worker_of(shard_id)]
    }

    fn queue<Value: Send + 'static>(
        &self,
        worker: &Sender<Job>,
        work: impl FnOnce(&mut WorkerState) -> Result<Value, String> + Send + 'static,
    ) -> Reply<Value> {
        let (sender, receiver) = oneshot::channel();
        let job: Job = Box::new(move |state| {
            let _ = sender.send(work(state));
        });

        if worker.send(job).is_err() {
            return Reply::stopped();
        }

        Reply {
            receiver: Some(receiver),
        }
    }
}

/// A queued request's result.
pub struct Reply<Value> {
    /// None when the request was never queued.
    receiver: Option<oneshot::Receiver<Result<Value, String>>>,
}

impl<Value> Reply<Value> {
    fn rejected() -> Self {
        Self { receiver: None }
    }

    fn stopped() -> Self {
        let (sender, receiver) = oneshot::channel();
        let _ = sender.send(Err("The message store thread stopped.".to_owned()));

        Self {
            receiver: Some(receiver),
        }
    }
}

impl<Value> std::future::IntoFuture for Reply<Value>
where
    Value: Send + 'static,
{
    type Output = Result<Value, StoreError>;
    type IntoFuture = std::pin::Pin<Box<dyn std::future::Future<Output = Self::Output> + Send>>;

    fn into_future(self) -> Self::IntoFuture {
        Box::pin(async move {
            let Some(receiver) = self.receiver else {
                return Err(StoreError::Overloaded);
            };

            match receiver.await {
                Ok(Ok(value)) => Ok(value),
                Ok(Err(error)) => Err(StoreError::Failed(error)),
                Err(_) => Err(StoreError::Failed(
                    "The message store thread stopped.".to_owned(),
                )),
            }
        })
    }
}

/// Runs a thread's jobs until every sender is gone. A job that panics loses only its own reply.
fn run(receiver: Receiver<Job>, mut state: WorkerState) {
    while let Ok(job) = receiver.recv() {
        let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| job(&mut state)));

        if result.is_err() {
            crate::log::error!(
                "A message store job panicked; its request failed, and the thread carries on with the next one. This is a bug worth reporting."
            );
        }
    }
}
