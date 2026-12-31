//! Keeps work about the same thing in the order it was asked for.

use std::{
    collections::HashMap,
    hash::Hash,
    sync::{Arc, Mutex, MutexGuard, PoisonError},
};

use tokio::sync::watch;

type Last<Key> = Mutex<HashMap<Key, watch::Receiver<()>>>;

/// Lines of work, one for each key. Work with different keys doesn't wait for each other.
pub struct Lines<Key: Eq + Hash> {
    /// The end of each line. It closes once that work is done.
    last: Arc<Last<Key>>,
}

/// A place in a line. The next in line goes once it's dropped.
pub struct Turn<Key: Eq + Hash> {
    last: Arc<Last<Key>>,
    key: Key,
    before: Option<watch::Receiver<()>>,
    done: watch::Sender<()>,
}

impl<Key: Eq + Hash> Default for Lines<Key> {
    fn default() -> Self {
        Self {
            last: Arc::default(),
        }
    }
}

impl<Key: Clone + Eq + Hash> Lines<Key> {
    /// Takes the next place in a line, right away.
    pub fn join(&self, key: Key) -> Turn<Key> {
        let (done, waiting) = watch::channel(());
        let before = lock(&self.last).insert(key.clone(), waiting);
        Turn {
            last: Arc::clone(&self.last),
            key,
            before,
            done,
        }
    }

    /// Waits until all that's in a line now is done.
    pub async fn wait(&self, key: &Key) {
        let last = lock(&self.last).get(key).cloned();
        if let Some(mut last) = last {
            // Nothing is ever sent, so this ends when the work does.
            let _ = last.changed().await;
        }
    }
}

impl<Key: Eq + Hash> Turn<Key> {
    /// Waits until everything before it is done.
    pub async fn come(&mut self) {
        if let Some(mut before) = self.before.take() {
            let _ = before.changed().await;
        }
    }
}

impl<Key: Eq + Hash> Drop for Turn<Key> {
    fn drop(&mut self) {
        let mut last = lock(&self.last);
        let is_last = last
            .get(&self.key)
            .is_some_and(|last| last.same_channel(&self.done.subscribe()));
        if is_last {
            last.remove(&self.key);
        }
    }
}

fn lock<Key>(last: &Last<Key>) -> MutexGuard<'_, HashMap<Key, watch::Receiver<()>>> {
    last.lock().unwrap_or_else(PoisonError::into_inner)
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use super::*;

    #[tokio::test]
    async fn works_in_order_and_forgets_empty_lines() {
        let lines = Arc::new(Lines::default());
        let written = Arc::new(Mutex::new(Vec::new()));
        let mut tasks = Vec::new();
        for number in 0..3 {
            let mut turn = lines.join("a");
            let written = Arc::clone(&written);
            tasks.push(tokio::spawn(async move {
                turn.come().await;
                // The first takes the longest.
                tokio::time::sleep(Duration::from_millis(20 - 10 * number)).await;
                written.lock().unwrap().push(number);
            }));
        }

        lines.wait(&"b").await;
        assert!(written.lock().unwrap().is_empty());
        lines.wait(&"a").await;
        assert_eq!(*written.lock().unwrap(), [0, 1, 2]);
        for task in tasks {
            task.await.unwrap();
        }
        assert!(lines.last.lock().unwrap().is_empty());
    }
}
