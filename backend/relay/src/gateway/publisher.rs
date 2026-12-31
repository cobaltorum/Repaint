//! Writes a shard's events to Redis, in order. While Redis can't be reached they wait here, and
//! once too many do, the shard stops reading from Discord until there's room again.

use std::{sync::Arc, time::Duration};

use repaint_service::{
    error, info,
    log::{self, Outage},
};
use tokio::{
    sync::{OwnedSemaphorePermit, Semaphore, mpsc},
    time::{self, Instant},
};

use crate::{
    gateway::owned::{Appended, Dispatch, Owned, WriteError},
    messages::{MessageEvent, Saves},
};

/// How much may wait to be written.
const MAX_ITEMS: usize = 10_000;
const MAX_BYTES: usize = 64 * 1024 * 1024;

/// How many dispatches are written at once.
const BATCH: usize = 100;

const RETRY_DELAY: Duration = Duration::from_millis(500);

/// How often the message half hears how far the stream is when no messages arrive.
const PROGRESS_EVERY: Duration = Duration::from_secs(5);

/// Something to write.
pub enum Work {
    Dispatch(Box<Dispatch>, Option<MessageEvent>),
    /// A heartbeat or lifecycle frame.
    Announce(String),
    Reply {
        channel: String,
        message: String,
    },
}

/// Something to write, and the room it takes up until it's written.
pub struct Item {
    work: Work,
    _room: Option<OwnedSemaphorePermit>,
}

/// Where a shard leaves what should be written.
pub struct Outbox {
    items: mpsc::Sender<Item>,
    room: Arc<Semaphore>,
}

impl Outbox {
    pub fn new() -> (Self, mpsc::Receiver<Item>) {
        let (items, receiver) = mpsc::channel(MAX_ITEMS);
        let room = Arc::new(Semaphore::new(MAX_BYTES));

        (Self { items, room }, receiver)
    }

    /// Queues something once there's room for it.
    pub async fn send(&self, work: Work) {
        let size = match &work {
            Work::Dispatch(dispatch, _) => dispatch.frame.len().min(MAX_BYTES),
            Work::Announce(_) | Work::Reply { .. } => 0,
        };
        let room = Arc::clone(&self.room)
            .acquire_many_owned(size as u32)
            .await
            .ok();

        // It only fails once the publisher stopped, which stops the shard too.
        let _ = self.items.send(Item { work, _room: room }).await;
    }
}

/// Writes what a shard's outbox holds.
pub struct Publisher {
    owned: Owned,
    saves: Saves,
    shard_count: u32,
    intents: u64,
    outage: Outage,
    told: Instant,
}

impl Publisher {
    pub fn new(owned: Owned, saves: Saves, shard_count: u32, intents: u64) -> Self {
        Self {
            owned,
            saves,
            shard_count,
            intents,
            outage: Outage::new("trying again every half second"),
            told: Instant::now(),
        }
    }

    /// Writes until the outbox is gone and empty.
    ///
    /// # Errors
    ///
    /// Returns an error when another relay owns the shard, or the stream isn't what it should be.
    pub async fn run(mut self, mut items: mpsc::Receiver<Item>) -> Result<(), String> {
        let mut received = Vec::new();

        while items.recv_many(&mut received, BATCH).await > 0 {
            let (mut batch, mut events, mut rooms) = (Vec::new(), Vec::new(), Vec::new());

            for Item { work, _room } in received.drain(..) {
                match work {
                    Work::Dispatch(dispatch, event) => {
                        batch.push(*dispatch);
                        events.push(event);
                        rooms.push(_room);
                    }
                    // A heartbeat says how far the stream is, so that has to be written first.
                    Work::Announce(frame) => {
                        self.append(&mut batch, &mut events).await?;
                        while self
                            .settle(self.owned.announce(&frame).await)
                            .await?
                            .is_none()
                        {}
                    }
                    Work::Reply { channel, message } => {
                        self.append(&mut batch, &mut events).await?;
                        while self
                            .settle(self.owned.publish(&channel, &message).await)
                            .await?
                            .is_none()
                        {}
                    }
                }
            }
            self.append(&mut batch, &mut events).await?;
        }
        Ok(())
    }

    /// Adds dispatches to the stream, and passes on what they do to messages.
    async fn append(
        &mut self,
        batch: &mut Vec<Dispatch>,
        events: &mut Vec<Option<MessageEvent>>,
    ) -> Result<(), String> {
        if batch.is_empty() {
            return Ok(());
        }

        let (shard_count, intents) = (self.shard_count, self.intents);
        let appended = loop {
            let written = self.owned.append(batch, shard_count, intents).await;
            if let Some(appended) = self.settle(written).await? {
                break appended;
            }
        };

        for ((dispatch, event), appended) in batch.drain(..).zip(events.drain(..)).zip(appended) {
            let newest = match appended {
                Appended::Added(id) => {
                    if event.is_some() || self.told.elapsed() >= PROGRESS_EVERY {
                        self.told = Instant::now();
                        self.saves.push(id, event);
                    }
                    id
                }
                // Written before an answer got lost, so its own ID isn't known.
                Appended::Had(newest) => {
                    self.saves.miss(newest);
                    newest
                }
            };

            if dispatch.session.is_some() {
                while self
                    .settle(
                        self.owned
                            .store_session(&dispatch, newest, shard_count)
                            .await,
                    )
                    .await?
                    .is_none()
                {}
            }
        }
        Ok(())
    }

    /// Handles how a write went. When Redis can't be reached, it waits a moment.
    ///
    /// # Returns
    ///
    /// What was written, or none when it should be tried again.
    async fn settle<Written>(
        &mut self,
        written: Result<Written, WriteError>,
    ) -> Result<Option<Written>, String> {
        let problem = match written {
            Ok(written) => {
                if let Some(lasted) = self.outage.recover() {
                    info!("Events reach Redis again after {}.", log::duration(lasted));
                }
                return Ok(Some(written));
            }
            Err(WriteError::Gap) => {
                return Err("Redis' stream isn't where this relay left it.".to_owned());
            }
            // The lease runs out while Redis is away.
            Err(WriteError::Lost) => match self.owned.renew().await {
                Ok(true) => return Ok(None),
                Ok(false) => return Err(self.owned.lost()),
                Err(problem) => problem,
            },
            Err(WriteError::Failed(problem)) => problem,
        };

        if let Some(progress) = self.outage.fail() {
            error!(
                "Events can't be written to Redis ({problem}); {progress}. They wait here meanwhile."
            );
        }
        time::sleep(RETRY_DELAY).await;
        Ok(None)
    }
}
