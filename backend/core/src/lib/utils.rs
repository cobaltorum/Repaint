//! Small pieces that many features share: locks, work kept in order, IDs, and text.

use std::{
    collections::{HashMap, HashSet},
    hash::Hash,
    io::Write,
    sync::{Arc, Mutex, MutexGuard, PoisonError},
    time::Duration,
};

use diesel::{
    QueryResult,
    deserialize::{self, FromSql, FromSqlRow},
    expression::AsExpression,
    pg::{Pg, PgValue},
    serialize::{self, IsNull, Output, ToSql},
    sql_query,
    sql_types::Text,
};
use diesel_async::{AsyncPgConnection, RunQueryDsl};
use repaint_text::length;
use tokio::{sync::watch, time::Instant};
use twilight_model::id::{Id, marker};

/// Takes a lock. Nothing panics halfway through a change, so what a poisoned one holds is still
/// right.
pub fn lock<Value: ?Sized>(mutex: &Mutex<Value>) -> MutexGuard<'_, Value> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

// Keeps work about the same thing in the order it was asked for.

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

// Keeps the same work from running twice at once.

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
        lock(&self.0)
    }
}

impl<Key: Copy + Eq + Hash> Drop for Working<'_, Key> {
    fn drop(&mut self) {
        self.busy.lock().remove(&self.key);
    }
}

// Remembers what was done lately, to not do it again too soon.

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
        let known = lock(&self.known);
        known.get(key).is_some_and(|ends| *ends > Instant::now())
    }

    /// Whether something wasn't done lately. If so, it now counts as done.
    pub fn claim(&self, key: Key, remembered: Duration) -> bool {
        let now = Instant::now();
        let mut known = lock(&self.known);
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

// Discord's IDs, named by what they belong to so one can't be passed for another.

pub type ChannelId = Id<marker::ChannelMarker>;
pub type GuildId = Id<marker::GuildMarker>;
pub type MessageId = Id<marker::MessageMarker>;
pub type RoleId = Id<marker::RoleMarker>;
pub type UserId = Id<marker::UserMarker>;

/// When Discord started counting, in milliseconds since 1970.
const DISCORD_EPOCH: i64 = 1_420_070_400_000;

/// Gets the lowest ID that something made at a time can have.
///
/// # Arguments
///
/// * `time` - Milliseconds since 1970.
pub fn first_id_at<Kind>(time: i64) -> Id<Kind> {
    let since = u64::try_from(time - DISCORD_EPOCH).unwrap_or_default();
    Id::new((since << 22).max(1))
}

/// Gets when something was made, which every ID holds, in milliseconds since 1970.
pub fn created_at<Kind>(id: Id<Kind>) -> i64 {
    (id.get() >> 22) as i64 + DISCORD_EPOCH
}

// What features' queries share: Discord's IDs in the database, where they're text, and locks.

/// An ID that's saved as text.
#[derive(AsExpression, Debug, FromSqlRow)]
#[diesel(sql_type = Text)]
pub struct SavedId<Kind: 'static>(pub Id<Kind>);

// Deriving these would ask the same of `Kind`, which only says what it's the ID of.
impl<Kind> Clone for SavedId<Kind> {
    fn clone(&self) -> Self {
        *self
    }
}

impl<Kind> Copy for SavedId<Kind> {}

impl<Kind> From<SavedId<Kind>> for Id<Kind> {
    fn from(saved: SavedId<Kind>) -> Self {
        saved.0
    }
}

impl<Kind: 'static> FromSql<Text, Pg> for SavedId<Kind> {
    fn from_sql(value: PgValue<'_>) -> deserialize::Result<Self> {
        let text = std::str::from_utf8(value.as_bytes())?;
        Ok(Self(text.parse()?))
    }
}

impl<Kind: std::fmt::Debug + 'static> ToSql<Text, Pg> for SavedId<Kind> {
    fn to_sql<'b>(&'b self, output: &mut Output<'b, '_, Pg>) -> serialize::Result {
        write!(output, "{}", self.0)?;
        Ok(IsNull::No)
    }
}

/// Waits for whoever else does something under the same key, also in other copies of Repaint. The
/// transaction's end lets them go on.
pub async fn lock_key(connection: &mut AsyncPgConnection, key: &str) -> QueryResult<()> {
    sql_query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))")
        .bind::<Text, _>(key)
        .execute(connection)
        .await
        .map(drop)
}

// Shortens text the way the TypeScript version does outside of messages.

/// Room for the note that says how much was left out.
const NOTE_LENGTH: usize = 23;

/// Cuts text that's longer than a limit, and says how much was left out.
pub fn shorten(text: &str, limit: usize) -> String {
    let full = length(text);
    if full <= limit {
        return text.to_owned();
    }
    let kept = limit.saturating_sub(NOTE_LENGTH);
    let units: Vec<u16> = text.encode_utf16().take(kept).collect();
    let text = String::from_utf16_lossy(&units);
    format!("{text}…({} more characters)", full - kept)
}

/// Cuts text that's longer than a limit, without a note.
pub fn cut(text: &str, limit: usize) -> String {
    let units: Vec<u16> = text.encode_utf16().take(limit).collect();
    String::from_utf16_lossy(&units)
}

/// Cuts text to what the title of a form can have.
pub fn form_title(text: &str) -> String {
    cut(text, 45)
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

    #[test]
    fn says_how_much_is_missing() {
        assert_eq!(shorten("abc", 3), "abc");
        assert_eq!(shorten(&"a".repeat(40), 30), "aaaaaaa…(33 more characters)");
    }
}
