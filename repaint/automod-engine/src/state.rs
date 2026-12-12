use ahash::AHashMap;
use std::collections::VecDeque;

const MAXIMUM_KEYS: usize = 2_500;

/// A bounded per-identity timestamp window used by spam triggers.
pub struct SlidingWindow {
    duration: f64,
    capacity: usize,
    states: AHashMap<String, WindowState>,
    insertion_order: VecDeque<(String, u64)>,
    next_generation: u64,
    next_sweep: f64,
}

struct WindowState {
    entries: VecDeque<f64>,
    generation: u64,
}

impl SlidingWindow {
    /// Creates a window with one trigger duration and match capacity.
    pub fn new(duration: f64, capacity: usize) -> Self {
        Self {
            duration,
            capacity,
            states: AHashMap::new(),
            insertion_order: VecDeque::new(),
            next_generation: 0,
            next_sweep: duration,
        }
    }

    /// Inserts an event and returns the number retained inside the active window.
    pub fn add(&mut self, key: &str, now: f64) -> usize {
        if now >= self.next_sweep {
            self.sweep(now);
        }

        if !self.states.contains_key(key) {
            self.evict_if_full();
            self.next_generation = self.next_generation.wrapping_add(1);

            let generation = self.next_generation;
            self.states.insert(
                key.to_owned(),
                WindowState {
                    entries: VecDeque::with_capacity(self.capacity),
                    generation,
                },
            );
            self.insertion_order.push_back((key.to_owned(), generation));
            self.compact_order_if_needed();
        }

        let state = self
            .states
            .get_mut(key)
            .expect("newly inserted window is missing");
        let cutoff = now - self.duration;

        while state
            .entries
            .front()
            .is_some_and(|timestamp| *timestamp <= cutoff)
        {
            state.entries.pop_front();
        }

        if state.entries.len() >= self.capacity {
            state.entries.pop_front();
        }

        state.entries.push_back(now);
        state.entries.len()
    }

    fn evict_if_full(&mut self) {
        while self.states.len() >= MAXIMUM_KEYS {
            let Some((key, generation)) = self.insertion_order.pop_front() else {
                break;
            };

            if self
                .states
                .get(&key)
                .is_some_and(|state| state.generation == generation)
            {
                self.states.remove(&key);
            }
        }
    }

    fn compact_order_if_needed(&mut self) {
        if self.insertion_order.len() <= MAXIMUM_KEYS * 2 {
            return;
        }

        self.insertion_order.retain(|(key, generation)| {
            self.states
                .get(key)
                .is_some_and(|state| state.generation == *generation)
        });
    }

    fn sweep(&mut self, now: f64) {
        let cutoff = now - self.duration;

        self.states.retain(|_, state| {
            while state
                .entries
                .front()
                .is_some_and(|timestamp| *timestamp <= cutoff)
            {
                state.entries.pop_front();
            }

            !state.entries.is_empty()
        });
        self.next_sweep = now + self.duration;
    }
}

/// Bounded per-identity rule cooldown expirations.
pub struct Cooldowns {
    entries: AHashMap<String, CooldownEntry>,
    insertion_order: VecDeque<(String, u64)>,
    next_generation: u64,
}

struct CooldownEntry {
    expires_at: f64,
    generation: u64,
}

impl Cooldowns {
    /// Creates an empty cooldown store.
    pub fn new() -> Self {
        Self {
            entries: AHashMap::new(),
            insertion_order: VecDeque::new(),
            next_generation: 0,
        }
    }

    /// Returns whether a key is still cooling down and removes expired entries lazily.
    pub fn active(&mut self, key: &str, now: f64) -> bool {
        let Some(entry) = self.entries.get(key) else {
            return false;
        };

        if entry.expires_at > now {
            return true;
        }

        self.entries.remove(key);
        false
    }

    /// Creates or replaces a key's cooldown expiration.
    pub fn set(&mut self, key: &str, expires_at: f64) {
        if let Some(entry) = self.entries.get_mut(key) {
            entry.expires_at = expires_at;
            return;
        }

        while self.entries.len() >= MAXIMUM_KEYS {
            let Some((oldest, generation)) = self.insertion_order.pop_front() else {
                break;
            };

            if self
                .entries
                .get(&oldest)
                .is_some_and(|entry| entry.generation == generation)
            {
                self.entries.remove(&oldest);
            }
        }

        self.next_generation = self.next_generation.wrapping_add(1);
        let generation = self.next_generation;
        self.entries.insert(
            key.to_owned(),
            CooldownEntry {
                expires_at,
                generation,
            },
        );
        self.insertion_order.push_back((key.to_owned(), generation));
        self.compact_order_if_needed();
    }

    fn compact_order_if_needed(&mut self) {
        if self.insertion_order.len() <= MAXIMUM_KEYS * 2 {
            return;
        }

        self.insertion_order.retain(|(key, generation)| {
            self.entries
                .get(key)
                .is_some_and(|entry| entry.generation == *generation)
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bounds_sliding_window_order_metadata() {
        let mut window = SlidingWindow::new(1.0, 2);

        for index in 0..20_000 {
            window.add(&index.to_string(), index as f64 * 2.0);
        }

        assert!(window.states.len() <= MAXIMUM_KEYS);
        assert!(window.insertion_order.len() <= MAXIMUM_KEYS * 2);
    }

    #[test]
    fn bounds_cooldown_order_metadata() {
        let mut cooldowns = Cooldowns::new();

        for index in 0..20_000 {
            let key = index.to_string();
            cooldowns.set(&key, index as f64);
            cooldowns.active(&key, index as f64);
        }

        assert!(cooldowns.entries.len() <= MAXIMUM_KEYS);
        assert!(cooldowns.insertion_order.len() <= MAXIMUM_KEYS * 2);
    }
}
