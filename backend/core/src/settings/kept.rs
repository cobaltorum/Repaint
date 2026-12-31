//! Values that are loaded once and kept until they change.

use std::{
    collections::HashMap,
    hash::Hash,
    sync::{
        Arc, Mutex, MutexGuard, PoisonError,
        atomic::{AtomicU64, Ordering},
    },
};

use futures_util::{
    FutureExt,
    future::{BoxFuture, Shared},
};
use repaint_database::Error;

/// Why settings couldn't be loaded.
#[derive(Clone, Debug, thiserror::Error)]
pub enum LoadError {
    #[error("the settings can't be loaded: {0}")]
    Database(Arc<Error>),
    #[error("loading the settings crashed")]
    Crashed,
}

impl From<Error> for LoadError {
    fn from(error: Error) -> Self {
        Self::Database(Arc::new(error))
    }
}

type Loading<Value> = Shared<BoxFuture<'static, Result<Arc<Value>, LoadError>>>;

enum Slot<Value> {
    Ready(Arc<Value>),
    /// Everyone who asks meanwhile waits for the same load. The number tells it from later ones.
    Loading(u64, Loading<Value>),
}

/// Values by key.
pub struct Kept<Key, Value> {
    slots: Mutex<HashMap<Key, Slot<Value>>>,
    loads: AtomicU64,
    /// The most that are kept.
    capacity: usize,
}

impl<Key, Value> Kept<Key, Value>
where
    Key: Copy + Eq + Hash + Send + Sync + 'static,
    Value: Send + Sync + 'static,
{
    pub fn new(capacity: usize) -> Self {
        Self {
            slots: Mutex::default(),
            loads: AtomicU64::new(0),
            capacity,
        }
    }

    /// Gets a value, loading it when it isn't there or `is_current` says it's outdated.
    ///
    /// # Arguments
    ///
    /// * `when_kept` - Runs when the loaded value is kept, which it isn't when it was forgotten
    ///   while it loaded.
    pub async fn get<Load>(
        self: &Arc<Self>,
        key: Key,
        is_current: impl Fn(&Value) -> bool,
        load: impl FnOnce() -> Load,
        when_kept: impl FnOnce(&Value) + Send + 'static,
    ) -> Result<Arc<Value>, LoadError>
    where
        Load: Future<Output = Result<Value, LoadError>> + Send + 'static,
    {
        let loading = {
            let mut slots = self.lock();
            match slots.get(&key) {
                Some(Slot::Ready(value)) if is_current(value) => return Ok(Arc::clone(value)),
                Some(Slot::Loading(_, loading)) => loading.clone(),
                _ => {
                    // Starting over is rare, and simpler than knowing which was used last.
                    if slots.len() >= self.capacity {
                        slots.clear();
                    }
                    let number = self.loads.fetch_add(1, Ordering::Relaxed);
                    let loading = self.start(key, number, load(), when_kept);
                    slots.insert(key, Slot::Loading(number, loading.clone()));
                    loading
                }
            }
        };
        loading.await
    }

    /// Loads a value in a task of its own, so it finishes even if everyone stops waiting.
    fn start(
        self: &Arc<Self>,
        key: Key,
        number: u64,
        load: impl Future<Output = Result<Value, LoadError>> + Send + 'static,
        when_kept: impl FnOnce(&Value) + Send + 'static,
    ) -> Loading<Value> {
        let kept = Arc::clone(self);
        let task = tokio::spawn(async move {
            // A crash must not leave the slot waiting forever.
            let result = tokio::spawn(load).await;
            let result = result.unwrap_or(Err(LoadError::Crashed)).map(Arc::new);

            let mut slots = kept.lock();
            if matches!(slots.get(&key), Some(Slot::Loading(current, _)) if *current == number) {
                match &result {
                    Ok(value) => {
                        when_kept(value);
                        slots.insert(key, Slot::Ready(Arc::clone(value)));
                    }
                    Err(_) => {
                        slots.remove(&key);
                    }
                }
            }
            result
        });
        task.map(|result| result.unwrap_or(Err(LoadError::Crashed)))
            .boxed()
            .shared()
    }

    /// Forgets a value, so the next to ask loads it again. A load that already started isn't kept.
    pub fn forget(&self, key: Key) {
        self.lock().remove(&key);
    }

    pub fn forget_all(&self) -> Vec<Key> {
        self.lock().drain().map(|(key, _)| key).collect()
    }

    // Nothing panics halfway through a change, so what a poisoned lock holds is still right.
    fn lock(&self) -> MutexGuard<'_, HashMap<Key, Slot<Value>>> {
        self.slots.lock().unwrap_or_else(PoisonError::into_inner)
    }
}
