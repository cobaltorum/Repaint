//! Remembers what was done lately, to not do it again too soon.

use std::{
    collections::HashMap,
    hash::Hash,
    sync::{Mutex, PoisonError},
    time::Duration,
};

use tokio::time::Instant;

pub struct Recent<Key> {
    /// Until when each is remembered.
    known: Mutex<HashMap<Key, Instant>>,
    capacity: usize,
}

impl<Key: Eq + Hash> Recent<Key> {
    /// # Arguments
    ///
    /// * `capacity` - How many are remembered at most. Once there's no room left, all are
    ///   forgotten.
    pub fn new(capacity: usize) -> Self {
        Self {
            known: Mutex::default(),
            capacity,
        }
    }

    /// Whether something was done lately.
    pub fn has(&self, key: &Key) -> bool {
        let known = self.known.lock().unwrap_or_else(PoisonError::into_inner);
        known.get(key).is_some_and(|ends| *ends > Instant::now())
    }

    /// Whether something wasn't done lately. If so, it now counts as done.
    pub fn claim(&self, key: Key, remembered: Duration) -> bool {
        let now = Instant::now();
        let mut known = self.known.lock().unwrap_or_else(PoisonError::into_inner);
        if known.get(&key).is_some_and(|ends| *ends > now) {
            return false;
        }
        if known.len() >= self.capacity {
            known.retain(|_, ends| *ends > now);
        }
        if known.len() >= self.capacity {
            known.clear();
        }
        known.insert(key, now + remembered);
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn remembers_for_a_while() {
        let recent = Recent::new(2);
        let long = Duration::from_secs(60);
        assert!(recent.claim(1, long));
        assert!(!recent.claim(1, long) && recent.has(&1) && !recent.has(&2));
        assert!(recent.claim(2, Duration::ZERO));
        assert!(recent.claim(2, Duration::ZERO));
        // What's over makes room first.
        assert!(recent.claim(3, long));
        assert!(!recent.claim(1, long));
        assert!(recent.claim(4, long));
        assert!(recent.claim(1, long));
    }
}
