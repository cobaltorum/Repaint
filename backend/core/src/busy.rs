//! Keeps the same work from running twice at once.

use std::{
    collections::HashSet,
    hash::Hash,
    sync::{Mutex, MutexGuard, PoisonError},
};

/// What's being worked on.
pub struct Busy<Key: Copy + Eq + Hash>(Mutex<HashSet<Key>>);

/// Work that's going on, until this is dropped.
pub struct Working<'a, Key: Copy + Eq + Hash> {
    busy: &'a Busy<Key>,
    key: Key,
}

impl<Key: Copy + Eq + Hash> Default for Busy<Key> {
    fn default() -> Self {
        Self(Mutex::default())
    }
}

impl<Key: Copy + Eq + Hash> Busy<Key> {
    /// Starts work, or gets none when the same is already going on.
    pub fn start(&self, key: Key) -> Option<Working<'_, Key>> {
        let is_free = self.lock().insert(key);
        is_free.then_some(Working { busy: self, key })
    }

    pub fn is_on(&self, key: Key) -> bool {
        self.lock().contains(&key)
    }

    fn lock(&self) -> MutexGuard<'_, HashSet<Key>> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

impl<Key: Copy + Eq + Hash> Drop for Working<'_, Key> {
    fn drop(&mut self) {
        self.busy.lock().remove(&self.key);
    }
}
