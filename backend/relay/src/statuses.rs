//! Members' custom statuses, for the servers that have them checked. Discord only sends them
//! together with everything else about who's online, so nearly all of that is left out here.

use std::{
    borrow::Cow,
    collections::{HashMap, HashSet},
    hash::{BuildHasher, Hash, RandomState},
    mem,
    sync::{Arc, Mutex, PoisonError, RwLock},
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use indexmap::IndexMap;
use redis::aio::ConnectionManager;
use repaint_service::{log, warning};
use serde::Deserialize;
use serde_json::{json, value::RawValue};
use tokio::{
    task::JoinHandle,
    time::{self, Instant},
};

// Which servers have custom statuses read, and how many statuses were left out for each. The
// core lists the servers in Redis, and shows the counts.

/// How often the list of servers is read.
const REFRESH_EVERY: Duration = Duration::from_secs(30);

/// How long a server stays listed after the core last listed it.
const LISTED_FOR: Duration = Duration::from_secs(90);

/// How long the list is trusted when it can't be read again.
const TRUSTED_FOR: Duration = Duration::from_secs(5 * 60);

const COUNTS_KEPT: Duration = Duration::from_secs(15 * 24 * 60 * 60);

/// What every shard's filter shares.
#[derive(Clone)]
pub struct Statuses {
    shared: Arc<Shared>,
    redis: ConnectionManager,
    namespace: String,
}

#[derive(Default)]
struct Shared {
    /// The servers, and when they were read.
    listed: RwLock<Option<(Instant, HashSet<u64>)>>,
    left_out: Mutex<HashMap<u64, u64>>,
}

impl Shared {
    pub fn is_listed(&self, guild_id: u64) -> bool {
        self.listed
            .read()
            .unwrap_or_else(PoisonError::into_inner)
            .as_ref()
            .is_some_and(|(read_at, guilds)| {
                read_at.elapsed() < TRUSTED_FOR && guilds.contains(&guild_id)
            })
    }

    pub fn list(&self, guilds: HashSet<u64>) {
        *self.listed.write().unwrap_or_else(PoisonError::into_inner) =
            Some((Instant::now(), guilds));
    }

    pub fn count_left_out(&self, guild_id: u64, count: u64) {
        let mut left_out = self.left_out.lock().unwrap_or_else(PoisonError::into_inner);
        *left_out.entry(guild_id).or_default() += count;
    }

    pub fn take_left_out(&self) -> HashMap<u64, u64> {
        mem::take(&mut *self.left_out.lock().unwrap_or_else(PoisonError::into_inner))
    }
}

impl Statuses {
    pub fn new(redis: ConnectionManager, namespace: String) -> Self {
        Self {
            shared: Arc::default(),
            redis,
            namespace,
        }
    }

    /// Makes a shard's filter.
    pub fn filter(&self) -> Filter {
        Filter::new(Arc::clone(&self.shared))
    }

    /// Reads the list, and goes on reading it.
    pub async fn start(&self) -> JoinHandle<()> {
        let statuses = self.clone();
        statuses.refresh().await;

        tokio::spawn(async move {
            loop {
                time::sleep(REFRESH_EVERY).await;
                statuses.refresh().await;
            }
        })
    }

    /// Writes the last counts, and tells the core that statuses are no longer read.
    pub async fn stop(&self) {
        self.write_left_out().await;
        let told = redis::cmd("DEL")
            .arg(format!("{}:statuses:relay", self.namespace))
            .query_async::<()>(&mut self.redis.clone())
            .await;
        report(told);
    }

    async fn refresh(&self) {
        report(self.read_listed().await);
        self.write_left_out().await;
    }

    async fn read_listed(&self) -> redis::RedisResult<()> {
        let mut redis = self.redis.clone();
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default();
        let guilds: Vec<String> = redis::cmd("ZRANGEBYSCORE")
            .arg(format!("{}:statuses:guilds", self.namespace))
            .arg(now.saturating_sub(LISTED_FOR).as_millis() as u64)
            .arg("+inf")
            .query_async(&mut redis)
            .await?;

        self.shared
            .list(guilds.iter().filter_map(|id| id.parse().ok()).collect());

        redis::cmd("SET")
            .arg(format!("{}:statuses:relay", self.namespace))
            .arg("1")
            .arg("PX")
            .arg(LISTED_FOR.as_millis() as u64)
            .query_async(&mut redis)
            .await
    }

    async fn write_left_out(&self) {
        let counts = self.shared.take_left_out();
        if counts.is_empty() {
            return;
        }

        let day = &log::timestamp(SystemTime::now())[..10];
        let key = format!("{}:statuses:dropped:{day}", self.namespace);
        let mut pipeline = redis::pipe();
        pipeline.atomic();

        for (guild_id, count) in &counts {
            pipeline
                .cmd("HINCRBY")
                .arg(&key)
                .arg(guild_id)
                .arg(count)
                .ignore();
        }

        pipeline
            .cmd("EXPIRE")
            .arg(&key)
            .arg(COUNTS_KEPT.as_secs())
            .ignore();

        let written = pipeline.query_async::<()>(&mut self.redis.clone()).await;
        if written.is_err() {
            for (guild_id, count) in counts {
                self.shared.count_left_out(guild_id, count);
            }
        }

        report(written);
    }
}

fn report(result: redis::RedisResult<()>) {
    if let Err(error) = result {
        warning!("Which servers have custom statuses read couldn't be updated in Redis ({error}).");
    }
}

// Passes on only new custom statuses of the servers that have them read, no more than a set
// rate, and with nothing else about the member.

/// Statuses a second for one server, and how many may come at once.
const SERVER_RATE: f64 = 5.0;
const SERVER_BURST: f64 = 25.0;

/// Statuses a second for one shard.
const SHARD_RATE: f64 = 50.0;

/// How many members' statuses are surely remembered for one shard. Up to twice as many are.
const REMEMBERED: usize = 200_000;

/// A status taken away this soon after it was passed on is passed on as gone.
const CLEAR_WITHIN: Duration = Duration::from_secs(120);

/// The type of an activity that's a custom status.
const CUSTOM: u8 = 4;

/// A member: their server and their own ID.
type Member = (u64, u64);

/// What becomes of a dispatch.
#[derive(Debug, PartialEq, Eq)]
pub enum Filtered {
    Unchanged,
    /// This packet is published in its place.
    Changed(String),
    LeftOut,
}

/// A shard's filter. It sees each dispatch once, in order.
pub struct Filter {
    shared: Arc<Shared>,
    hasher: RandomState,
    seen: Seen,
    /// When each member's status was last passed on.
    passed: HashMap<Member, Instant>,
    rate: Bucket,
    server_rates: HashMap<u64, Bucket>,
    /// The bot itself, who stays in member lists.
    bot_id: String,
}

/// Each member's last status, forgetting the least lately seen ones.
#[derive(Default)]
struct Seen {
    lately: HashMap<Member, u64>,
    before: HashMap<Member, u64>,
}

impl Seen {
    fn get(&self, member: Member) -> Option<u64> {
        let status = self.lately.get(&member);
        status.or_else(|| self.before.get(&member)).copied()
    }

    fn set(&mut self, member: Member, status: u64) {
        self.lately.insert(member, status);
        if self.lately.len() >= REMEMBERED {
            self.before = mem::take(&mut self.lately);
        }
    }
}

/// How much of a rate is left.
struct Bucket {
    left: f64,
    at: Instant,
}

impl Bucket {
    fn refill(&mut self, now: Instant, rate: f64, most: f64) {
        let gained = now.duration_since(self.at).as_secs_f64() * rate;
        self.left = most.min(self.left + gained);
        self.at = now;
    }
}

#[derive(Deserialize)]
struct Presence<'raw> {
    guild_id: Option<&'raw str>,
    user: User<'raw>,
    status: Option<&'raw str>,
    #[serde(borrow)]
    activities: Option<Vec<Activity<'raw>>>,
}

#[derive(Deserialize)]
struct User<'raw> {
    id: &'raw str,
}

#[derive(Deserialize)]
struct Activity<'raw> {
    #[serde(rename = "type")]
    kind: u8,
    #[serde(borrow)]
    state: Option<Cow<'raw, str>>,
    #[serde(borrow)]
    emoji: Option<Emoji<'raw>>,
}

#[derive(Deserialize)]
struct Emoji<'raw> {
    #[serde(borrow)]
    name: Option<Cow<'raw, str>>,
    id: Option<&'raw str>,
    animated: Option<bool>,
}

/// A custom status's text and emoji.
struct CustomStatus<'presence> {
    text: &'presence str,
    emoji: Option<(&'presence str, &'presence Emoji<'presence>)>,
}

impl Presence<'_> {
    fn is_offline(&self) -> bool {
        self.status == Some("offline")
    }

    fn custom_status(&self) -> Option<CustomStatus<'_>> {
        let activities = self.activities.as_ref()?;
        let activity = activities.iter().find(|activity| activity.kind == CUSTOM)?;
        let text = activity.state.as_deref().unwrap_or_default();
        let emoji = activity.emoji.as_ref().and_then(|emoji| {
            let name = emoji.name.as_deref().filter(|name| !name.is_empty())?;
            Some((name, emoji))
        });

        (!text.is_empty() || emoji.is_some()).then_some(CustomStatus { text, emoji })
    }
}

impl Filter {
    fn new(shared: Arc<Shared>) -> Self {
        Self {
            shared,
            hasher: RandomState::new(),
            seen: Seen::default(),
            passed: HashMap::new(),
            rate: Bucket {
                left: SHARD_RATE,
                at: Instant::now(),
            },
            server_rates: HashMap::new(),
            bot_id: String::new(),
        }
    }

    /// Decides what of a dispatch is published.
    pub fn apply(&mut self, kind: &str, sequence: u64, data: &RawValue) -> Filtered {
        let changed = match kind {
            "PRESENCE_UPDATE" => self.presence(data),
            "GUILD_CREATE" => self.guild(data),
            "GUILD_MEMBERS_CHUNK" => without_presences(data),
            "READY" => self.ready(data),
            _ => return Filtered::Unchanged,
        };

        match changed {
            Ok(Some(data)) => Filtered::Changed(format!(
                r#"{{"t":"{kind}","s":{sequence},"op":0,"d":{data}}}"#
            )),
            Ok(None) if kind == "PRESENCE_UPDATE" => Filtered::LeftOut,
            Ok(None) => Filtered::Unchanged,
            Err(error) => {
                warning!("A {kind} couldn't be read for custom statuses ({error}).");
                // A presence that can't be judged is left out. Nothing else is.
                if kind == "PRESENCE_UPDATE" {
                    Filtered::LeftOut
                } else {
                    Filtered::Unchanged
                }
            }
        }
    }

    fn ready(&mut self, data: &RawValue) -> serde_json::Result<Option<String>> {
        #[derive(Deserialize)]
        struct Ready<'raw> {
            #[serde(borrow)]
            user: User<'raw>,
        }

        let ready: Ready = serde_json::from_str(data.get())?;
        ready.user.id.clone_into(&mut self.bot_id);

        Ok(None)
    }

    fn presence(&mut self, data: &RawValue) -> serde_json::Result<Option<String>> {
        let presence: Presence = serde_json::from_str(data.get())?;
        let Some(member) = presence
            .guild_id
            .and_then(|guild_id| Some((guild_id.parse().ok()?, presence.user.id.parse().ok()?)))
        else {
            return Ok(None);
        };

        // Someone offline shows no status, which says nothing about whether they have one.
        if !self.shared.is_listed(member.0) || presence.is_offline() {
            return Ok(None);
        }

        let now = Instant::now();
        let status = presence.custom_status();
        let hash = self.hash(status.as_ref());
        let before = self.seen.get(member);

        let Some(status) = status else {
            self.seen.set(member, hash);
            return Ok(self.take_back(&presence, member, now));
        };
        if before == Some(hash) {
            self.seen.set(member, hash);
            return Ok(None);
        }

        // One over the rate isn't remembered, so the member's next presence offers it again.
        if !self.has_room(member.0, now) {
            self.shared.count_left_out(member.0, 1);
            let gone = self.take_back(&presence, member, now);
            if gone.is_some() {
                self.seen.set(member, self.hash(None));
            }
            return Ok(gone);
        }

        self.seen.set(member, hash);

        // The rate keeps these few.
        self.passed
            .retain(|_, at| now.duration_since(*at) < CLEAR_WITHIN);
        self.passed.insert(member, now);

        Ok(Some(cut(&presence, Some(&status), before.is_some())))
    }

    /// Says a status is gone if it was passed on a moment ago, so nobody thinks it stayed.
    fn take_back(&mut self, presence: &Presence, member: Member, now: Instant) -> Option<String> {
        let passed_at = *self.passed.get(&member)?;
        if now.duration_since(passed_at) >= CLEAR_WITHIN {
            return None;
        }

        self.passed.remove(&member);
        Some(cut(presence, None, true))
    }

    /// Remembers the statuses a server starts with, and takes out who's online and every member
    /// the core doesn't need to start with.
    fn guild(&mut self, data: &RawValue) -> serde_json::Result<Option<String>> {
        #[derive(Deserialize)]
        struct VoiceState<'raw> {
            user_id: &'raw str,
        }

        #[derive(Deserialize)]
        struct GuildMember<'raw> {
            #[serde(borrow)]
            user: User<'raw>,
        }

        let mut guild: IndexMap<&str, &RawValue> = serde_json::from_str(data.get())?;
        if guild
            .get("unavailable")
            .is_some_and(|value| value.get() == "true")
        {
            return Ok(None);
        }

        let field = |name: &str| guild.get(name).map_or("[]", |value| value.get());
        let guild_id = guild
            .get("id")
            .and_then(|id| id.get().trim_matches('"').parse().ok());

        if let Some(guild_id) = guild_id
            && self.shared.is_listed(guild_id)
        {
            for presence in serde_json::from_str::<Vec<Presence>>(field("presences"))? {
                if let Ok(user_id) = presence.user.id.parse()
                    && !presence.is_offline()
                {
                    let hash = self.hash(presence.custom_status().as_ref());
                    self.seen.set((guild_id, user_id), hash);
                }
            }
        }

        let voice_states: Vec<VoiceState> = serde_json::from_str(field("voice_states"))?;
        let mut kept: HashSet<&str> = voice_states.iter().map(|state| state.user_id).collect();
        kept.insert(&self.bot_id);

        let mut members = Vec::new();
        for raw in serde_json::from_str::<Vec<&RawValue>>(field("members"))? {
            let member: GuildMember = serde_json::from_str(raw.get())?;
            if kept.contains(member.user.id) {
                members.push(raw);
            }
        }

        let members = serde_json::value::to_raw_value(&members)?;
        let nobody = RawValue::from_string("[]".to_owned())?;
        guild.insert("presences", &nobody);
        guild.insert("members", &members);

        serde_json::to_string(&guild).map(Some)
    }

    /// Takes one from the server's rate and the shard's, if both have one left.
    fn has_room(&mut self, guild_id: u64, now: Instant) -> bool {
        let server = self.server_rates.entry(guild_id).or_insert(Bucket {
            left: SERVER_BURST,
            at: now,
        });
        server.refill(now, SERVER_RATE, SERVER_BURST);
        self.rate.refill(now, SHARD_RATE, SHARD_RATE);

        if server.left < 1.0 || self.rate.left < 1.0 {
            return false;
        }

        server.left -= 1.0;
        self.rate.left -= 1.0;

        true
    }

    fn hash(&self, status: Option<&CustomStatus>) -> u64 {
        let parts = status.map(|status| {
            let emoji = status.emoji.map(|(name, emoji)| (name, emoji.id));
            (status.text, emoji)
        });

        self.hash_one(parts)
    }

    fn hash_one(&self, value: impl Hash) -> u64 {
        self.hasher.hash_one(value)
    }
}

fn without_presences(data: &RawValue) -> serde_json::Result<Option<String>> {
    let mut chunk: IndexMap<&str, &RawValue> = serde_json::from_str(data.get())?;

    match chunk.shift_remove("presences") {
        Some(_) => serde_json::to_string(&chunk).map(Some),
        None => Ok(None),
    }
}

/// Cuts a presence down to the server, the member, and their custom status.
fn cut(presence: &Presence, status: Option<&CustomStatus>, is_change: bool) -> String {
    let activities: Vec<_> = status
        .iter()
        .map(|status| {
            let mut activity = json!({
                "id": if is_change { "changed" } else { "custom" },
                "name": "Custom Status",
                "type": CUSTOM,
                "created_at": 0,
                "state": status.text
            });

            if let Some((name, emoji)) = status.emoji {
                activity["emoji"] = json!({ "name": name });
                if let Some(id) = emoji.id {
                    activity["emoji"]["id"] = id.into();
                }
                if emoji.animated == Some(true) {
                    activity["emoji"]["animated"] = true.into();
                }
            }

            activity
        })
        .collect();

    json!({
        "guild_id": presence.guild_id,
        "user": { "id": presence.user.id },
        "status": presence.status.unwrap_or("online"),
        "client_status": {},
        "activities": activities
    })
    .to_string()
}

#[cfg(test)]
mod tests {
    use serde_json::Value;

    use super::*;

    fn filter() -> Filter {
        let shared = Arc::new(Shared::default());
        shared.list(HashSet::from([1]));
        let mut filter = Filter::new(shared);
        let ready = raw(json!({ "user": { "id": "99" } }));
        assert_eq!(filter.apply("READY", 1, &ready), Filtered::Unchanged);
        filter
    }

    fn raw(value: Value) -> Box<RawValue> {
        RawValue::from_string(value.to_string()).unwrap()
    }

    fn presence(guild: &str, user: u64, text: Option<&str>) -> Value {
        let mut activities = vec![json!({ "type": 0, "name": "A game", "state": "Level 3" })];
        activities.extend(text.map(|text| {
            json!({ "type": 4, "name": "Custom Status", "state": text, "emoji": { "name": "🎨" } })
        }));
        json!({
            "guild_id": guild, "user": { "id": user.to_string() }, "status": "idle",
            "client_status": { "desktop": "idle" }, "activities": activities
        })
    }

    /// Applies a presence, and gets the activities that are passed on.
    fn activities(filter: &mut Filter, presence: Value) -> Option<Value> {
        match filter.apply("PRESENCE_UPDATE", 5, &raw(presence)) {
            Filtered::Changed(packet) => {
                let packet: Value = serde_json::from_str(&packet).unwrap();
                assert_eq!(
                    (&packet["t"], &packet["s"]),
                    (&"PRESENCE_UPDATE".into(), &5.into())
                );
                assert_eq!(packet["d"]["client_status"], json!({}));
                assert_eq!(packet["d"]["status"], "idle");
                Some(packet["d"]["activities"].clone())
            }
            Filtered::LeftOut => None,
            Filtered::Unchanged => panic!("a presence is never passed on whole"),
        }
    }

    #[tokio::test(start_paused = true)]
    async fn passes_on_each_new_status_once() {
        let mut filter = filter();

        let first = activities(&mut filter, presence("1", 7, Some("hi"))).unwrap();
        assert_eq!(
            first,
            json!([{
                "id": "custom", "name": "Custom Status", "type": 4, "created_at": 0,
                "state": "hi", "emoji": { "name": "🎨" }
            }])
        );
        assert_eq!(activities(&mut filter, presence("1", 7, Some("hi"))), None);
        let second = activities(&mut filter, presence("1", 7, Some("other"))).unwrap();
        assert_eq!(second[0]["id"], "changed");

        // Taken away soon after, it's said once.
        assert_eq!(
            activities(&mut filter, presence("1", 7, None)),
            Some(json!([]))
        );
        assert_eq!(activities(&mut filter, presence("1", 7, None)), None);

        // Taken away much later, it isn't.
        assert!(activities(&mut filter, presence("1", 7, Some("hi"))).is_some());
        tokio::time::advance(CLEAR_WITHIN).await;
        assert_eq!(activities(&mut filter, presence("1", 7, None)), None);

        let mut offline = presence("1", 8, Some("hi"));
        offline["status"] = "offline".into();
        assert_eq!(activities(&mut filter, offline), None);
        assert_eq!(activities(&mut filter, presence("2", 7, Some("hi"))), None);
        assert_eq!(activities(&mut filter, json!({ "user": {} })), None);

        // A list that couldn't be read for long isn't trusted.
        tokio::time::advance(Duration::from_secs(300)).await;
        assert_eq!(activities(&mut filter, presence("1", 9, Some("hi"))), None);
    }

    #[tokio::test(start_paused = true)]
    async fn keeps_to_the_rate() {
        let mut filter = filter();
        let pass =
            |filter: &mut Filter, user, text| activities(filter, presence("1", user, Some(text)));

        for user in 0..25 {
            assert!(pass(&mut filter, user, "hi").is_some());
        }

        assert_eq!(pass(&mut filter, 25, "hi"), None);

        // The status it would replace was passed on, so that one is said to be gone.
        assert_eq!(pass(&mut filter, 3, "new"), Some(json!([])));
        assert_eq!(filter.shared.take_left_out(), HashMap::from([(1, 2)]));

        tokio::time::advance(Duration::from_millis(200)).await;
        assert!(pass(&mut filter, 25, "hi").is_some());
        assert_eq!(pass(&mut filter, 26, "hi"), None);
    }

    #[tokio::test]
    async fn trims_servers_and_member_lists() {
        let mut filter = filter();
        let member = |id: &str| json!({ "user": { "id": id }, "roles": [] });
        let guild = raw(json!({
            "id": "1", "presences": [presence("1", 7, Some("hi"))], "name": "A \"server\"",
            "members": [member("99"), member("7"), member("8")],
            "voice_states": [{ "user_id": "8" }]
        }));

        let Filtered::Changed(packet) = filter.apply("GUILD_CREATE", 2, &guild) else {
            panic!("the server wasn't trimmed");
        };

        assert_eq!(
            packet,
            r#"{"t":"GUILD_CREATE","s":2,"op":0,"d":{"id":"1","presences":[],"name":"A \"server\"","members":[{"user":{"id":"99"},"roles":[]},{"user":{"id":"8"},"roles":[]}],"voice_states":[{"user_id":"8"}]}}"#
        );

        // The status it came with isn't new.
        assert_eq!(activities(&mut filter, presence("1", 7, Some("hi"))), None);

        let chunk = raw(json!({ "guild_id": "1", "presences": [1], "members": [] }));
        assert_eq!(
            filter.apply("GUILD_MEMBERS_CHUNK", 3, &chunk),
            Filtered::Changed(
                r#"{"t":"GUILD_MEMBERS_CHUNK","s":3,"op":0,"d":{"guild_id":"1","members":[]}}"#
                    .to_owned()
            )
        );

        let unavailable = raw(json!({ "id": "1", "unavailable": true }));
        assert_eq!(
            filter.apply("GUILD_CREATE", 4, &unavailable),
            Filtered::Unchanged
        );
    }
}
