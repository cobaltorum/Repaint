//! Which messages Repaint deletes itself, so the events about them aren't taken for someone
//! else's doing. And who deleted the others.

mod attribution;

use std::{
    collections::HashMap,
    sync::{Mutex, MutexGuard, PoisonError},
    time::Duration,
};

use tokio::{sync::watch, time::Instant};

use crate::ids::{MessageId, UserId};
use attribution::Attributing;
pub use attribution::{Attribution, Deleted};

/// How long after a deletion its event can still arrive.
const REMEMBERED: Duration = Duration::from_secs(120);

/// How long Repaint is known to be deleting a message.
const ANNOUNCED: Duration = Duration::from_secs(30);

/// Whether a deletion was handled, or none while it's going on.
type Progress = Option<bool>;

#[derive(Default)]
pub struct Deletions {
    reserved: Mutex<HashMap<MessageId, Reserved>>,
    announced: Mutex<HashMap<MessageId, Announced>>,
    attributing: Attributing,
}

struct Reserved {
    progress: watch::Receiver<Progress>,
    /// None while the deletion goes on.
    ends: Option<Instant>,
}

/// Who had Repaint delete a message.
struct Announced {
    /// None when it was Repaint's own idea.
    actor_id: Option<UserId>,
    ends: Instant,
}

/// Messages that are being deleted and logged together. Dropping it without finishing leaves
/// them to their events.
pub struct Reservation<'a> {
    deletions: &'a Deletions,
    pub ids: Vec<MessageId>,
    progress: watch::Sender<Progress>,
}

impl Deletions {
    /// Takes over deleting messages, except those that are already being deleted.
    pub fn reserve(&self, ids: impl IntoIterator<Item = MessageId>) -> Reservation<'_> {
        let (progress, watching) = watch::channel(None);
        let mut reserved = lock(&self.reserved);
        let now = Instant::now();
        reserved.retain(|_, known| known.ends.is_none_or(|ends| ends > now));

        let mut own = Vec::new();
        for id in ids {
            reserved.entry(id).or_insert_with(|| {
                own.push(id);
                Reserved {
                    progress: watching.clone(),
                    ends: None,
                }
            });
        }
        drop(reserved);
        Reservation {
            deletions: self,
            ids: own,
            progress,
        }
    }

    /// Leaves out the messages that Repaint deleted and logged itself. Waits for those it's
    /// still deleting.
    pub async fn without_own(&self, ids: &[MessageId]) -> Vec<MessageId> {
        let known: Vec<_> = {
            let reserved = lock(&self.reserved);
            let progress = |id| {
                reserved
                    .get(id)
                    .map(|known: &Reserved| known.progress.clone())
            };
            ids.iter().map(progress).collect()
        };
        let mut left = Vec::new();
        for (id, progress) in ids.iter().zip(known) {
            let is_handled = match progress {
                Some(mut progress) => {
                    let done = progress.wait_for(Option::is_some).await;
                    done.is_ok_and(|done| *done == Some(true))
                }
                None => false,
            };
            if !is_handled {
                left.push(*id);
            }
        }
        left
    }

    /// Notes that Repaint is about to delete messages, and for whom, so reports about them can
    /// say so.
    pub fn announce(&self, ids: &[MessageId], actor_id: Option<UserId>) {
        let mut announced = lock(&self.announced);
        let now = Instant::now();
        announced.retain(|_, known| known.ends > now);
        let ends = now + ANNOUNCED;
        announced.extend(ids.iter().map(|id| (*id, Announced { actor_id, ends })));
    }

    /// Takes that back for messages that weren't deleted.
    pub fn retract(&self, ids: impl IntoIterator<Item = MessageId>) {
        let mut announced = lock(&self.announced);
        for id in ids {
            announced.remove(&id);
        }
    }
}

impl Reservation<'_> {
    /// Notes that the deletion was logged, so its events have nothing left to do.
    pub fn finish(self) {
        let mut reserved = lock(&self.deletions.reserved);
        let ends = Instant::now() + REMEMBERED;
        for id in &self.ids {
            if let Some(known) = reserved.get_mut(id) {
                known.ends = Some(ends);
            }
        }
        self.progress.send_replace(Some(true));
    }
}

impl Drop for Reservation<'_> {
    fn drop(&mut self) {
        if self.progress.borrow().is_some() {
            return;
        }
        let mut reserved = lock(&self.deletions.reserved);
        for id in &self.ids {
            reserved.remove(id);
        }
        self.progress.send_replace(Some(false));
    }
}

fn lock<Value>(map: &Mutex<Value>) -> MutexGuard<'_, Value> {
    map.lock().unwrap_or_else(PoisonError::into_inner)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn leaves_events_to_whoever_deletes() {
        let deletions = Deletions::default();
        let ids: Vec<MessageId> = [1, 2, 3].map(MessageId::new).into();
        let first = deletions.reserve(ids[..2].iter().copied());
        let second = deletions.reserve(ids[1..].iter().copied());
        assert_eq!(second.ids, ids[2..]);

        first.finish();
        drop(second);
        assert_eq!(deletions.without_own(&ids).await, ids[2..]);
    }
}
