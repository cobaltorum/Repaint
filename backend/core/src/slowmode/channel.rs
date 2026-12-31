//! How busy one channel is.

use std::collections::{HashSet, VecDeque};

use repaint_config::slowmode::{AutomaticSlowmode, Sensitivity, SlowmodeGroup, ThresholdSlowmode};

use super::Raised;
use crate::ids::{GuildId, UserId};

/// What slowmode steps through, in seconds. These are the ones Discord offers.
const STEPS: [u32; 14] = [
    2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1_800, 3_600, 7_200, 21_600,
];

/// How far back messages are counted, in seconds.
const COUNTED: usize = 60;

/// The seconds a channel's pace is measured over.
const PACE_WINDOW: usize = 10;

/// How many of the latest messages' authors are known.
const KNOWN_AUTHORS: usize = 32;

/// The fewest people who make a channel busy, so two people chatting quickly don't.
const FEWEST_AUTHORS: usize = 3;

/// How often the pace is measured, in milliseconds.
const SAMPLE_EVERY: i64 = 60_000;

/// How many samples it takes to know a channel's normal pace.
const NEEDED_SAMPLES: u32 = 10;

/// How much a new sample counts. About half an hour of them make up the pace.
const SMOOTHING: f64 = 2.0 / 31.0;

/// A channel that Repaint may slow down.
pub struct Watched {
    pub guild_id: GuildId,
    counter: Counter,
    /// The latest last.
    authors: VecDeque<UserId>,
    /// How many messages 10 normal seconds have.
    pace: f64,
    samples: u32,
    sampled_at: i64,
    pub checked_at: i64,
    pub busy_since: Option<i64>,
    pub calm_since: Option<i64>,
    pub raised: Option<Raised>,
    /// Whether Repaint is changing its slowmode right now.
    pub is_changing: bool,
}

/// How many messages came in each of the last 60 seconds.
struct Counter {
    seconds: [u16; COUNTED],
    /// The second of the latest message or count, since 1970.
    second: i64,
}

impl Counter {
    fn new(now: i64) -> Self {
        Self {
            seconds: [0; COUNTED],
            second: now.div_euclid(1_000),
        }
    }

    fn add(&mut self, now: i64) {
        let index = self.advance(now);
        self.seconds[index] = self.seconds[index].saturating_add(1);
    }

    fn count(&mut self, seconds: usize, now: i64) -> usize {
        let index = self.advance(now);
        (0..seconds.min(COUNTED))
            .map(|ago| usize::from(self.seconds[(index + COUNTED - ago) % COUNTED]))
            .sum()
    }

    /// Empties the seconds that passed, and gets the place of the current one.
    fn advance(&mut self, now: i64) -> usize {
        let second = now.div_euclid(1_000);
        let place = |second: i64| second.rem_euclid(COUNTED as i64) as usize;
        for passed in 1..=(second - self.second).min(COUNTED as i64) {
            self.seconds[place(self.second + passed)] = 0;
        }
        self.second = self.second.max(second);
        place(self.second)
    }
}

/// How busy a channel is, by its group's rules.
#[derive(Debug)]
pub struct Assessment {
    pub messages: usize,
    pub authors: usize,
    /// How many seconds they came in.
    pub window: usize,
    /// The slowmode it should have, or none when it isn't busy.
    pub target: Option<u32>,
    pub is_calm: bool,
    /// Why it's busy, for Discord's audit log.
    pub cause: String,
    /// How many messages 10 normal seconds have, once that's known.
    pub pace: Option<f64>,
}

impl Watched {
    pub fn new(guild_id: GuildId, now: i64) -> Self {
        Self {
            guild_id,
            counter: Counter::new(now),
            authors: VecDeque::new(),
            pace: 0.0,
            samples: 0,
            sampled_at: now,
            checked_at: 0,
            busy_since: None,
            calm_since: None,
            raised: None,
            is_changing: false,
        }
    }

    pub fn add(&mut self, author_id: UserId, now: i64) {
        self.counter.add(now);
        if self.authors.len() == KNOWN_AUTHORS {
            self.authors.pop_front();
        }
        self.authors.push_back(author_id);
    }

    /// Whether nobody has written in it for a while, in milliseconds.
    pub fn is_idle(&self, now: i64, after: i64) -> bool {
        now - self.counter.second * 1_000 > after
    }

    /// Counts the different authors of the latest messages.
    fn distinct_authors(&self, messages: usize) -> usize {
        let latest = self.authors.iter().rev().take(messages);
        latest.collect::<HashSet<_>>().len()
    }

    pub fn assess(&mut self, group: &SlowmodeGroup, current: u32, now: i64) -> Assessment {
        match group {
            SlowmodeGroup::Automatic(own) => self.assess_pace(own, current, now),
            SlowmodeGroup::Thresholds(own) => self.assess_thresholds(own, now),
        }
    }

    fn assess_thresholds(&mut self, group: &ThresholdSlowmode, now: i64) -> Assessment {
        let mut strongest = Assessment {
            messages: 0,
            authors: 0,
            window: 0,
            target: None,
            is_calm: true,
            cause: String::new(),
            pace: None,
        };
        for trigger in &group.triggers {
            let window = usize::try_from(trigger.window_ms / 1_000).unwrap_or(COUNTED);
            let target = seconds(trigger.slowmode_ms);
            let messages = self.counter.count(window, now);
            if (messages as i64) < trigger.messages
                || strongest.target.is_some_and(|known| target <= known)
            {
                continue;
            }
            let authors = self.distinct_authors(messages);
            if (authors as i64) < trigger.authors {
                continue;
            }
            let people = if trigger.authors == 1 {
                "person"
            } else {
                "people"
            };
            strongest = Assessment {
                messages,
                authors,
                window,
                target: Some(target),
                is_calm: false,
                cause: format!(
                    "reaching the threshold of {} messages from at least {} {people} within \
                     {window} seconds",
                    trigger.messages, trigger.authors
                ),
                pace: None,
            };
        }
        strongest
    }

    fn assess_pace(&mut self, group: &AutomaticSlowmode, current: u32, now: i64) -> Assessment {
        self.sample_pace(now);
        let messages = self.counter.count(PACE_WINDOW, now);
        let times = match group.sensitivity {
            Sensitivity::Low => 4,
            Sensitivity::Normal => 3,
            Sensitivity::High => 2,
        };
        let fewest = group.minimum_messages;
        let is_known = self.samples >= NEEDED_SAMPLES;
        let needed = if is_known {
            fewest.max((self.pace * f64::from(times)).ceil() as i64)
        } else {
            fewest
        };
        let is_over = messages as i64 >= needed;
        let authors = if is_over {
            self.distinct_authors(messages)
        } else {
            0
        };
        let is_busy = is_over && authors >= FEWEST_AUTHORS;
        Assessment {
            messages,
            authors,
            window: PACE_WINDOW,
            target: is_busy.then(|| step_up(current, seconds(group.maximum_slowmode_ms))),
            // This is well under what's busy, so slowmode doesn't go up and down around one pace.
            is_calm: (messages as f64) < needed as f64 / 2.0,
            cause: if is_known {
                format!(
                    "over {times} times this channel's normal pace of about {} messages per 10 \
                     seconds",
                    self.pace.round()
                )
            } else {
                format!(
                    "reaching the group's minimum of {fewest} messages from at least \
                     {FEWEST_AUTHORS} people (Repaint is still learning this channel's normal pace)"
                )
            },
            pace: is_known.then_some(self.pace),
        }
    }

    /// Learns the channel's normal pace, one sample a minute. Busy times aren't normal.
    fn sample_pace(&mut self, now: i64) {
        let minutes = (now - self.sampled_at).div_euclid(SAMPLE_EVERY);
        if minutes < 1 {
            return;
        }
        self.sampled_at += minutes * SAMPLE_EVERY;
        if self.raised.is_some() || self.busy_since.is_some() {
            return;
        }
        let latest = self.counter.count(COUNTED, now) as f64 * PACE_WINDOW as f64 / COUNTED as f64;
        for minute in (1..=minutes.min(60)).rev() {
            self.samples += 1;
            // The first ones count evenly, or the pace would stay close to 0 for long.
            let weight = SMOOTHING.max(1.0 / f64::from(self.samples));
            // Minutes before the last had no messages, or they would have been sampled then.
            let sample = if minute == 1 { latest } else { 0.0 };
            self.pace += (sample - self.pace) * weight;
        }
    }
}

fn seconds(milliseconds: i64) -> u32 {
    u32::try_from(milliseconds / 1_000).unwrap_or_default()
}

fn step_up(current: u32, highest: u32) -> u32 {
    let next = STEPS.into_iter().find(|step| *step > current);
    next.unwrap_or(highest).min(highest)
}

pub fn step_down(current: u32, original: u32) -> u32 {
    let previous = STEPS.into_iter().rfind(|step| *step < current);
    previous.unwrap_or_default().max(original)
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    fn group(data: serde_json::Value) -> SlowmodeGroup {
        serde_json::from_value(data).unwrap()
    }

    fn send(channel: &mut Watched, count: u64, authors: u64, at: i64) {
        for index in 0..count {
            channel.add(UserId::new(1 + index % authors), at);
        }
    }

    #[test]
    fn follows_the_strongest_threshold() {
        let trigger = |messages: i64, window: i64, slowmode: i64| {
            json!({
                "messages": messages, "authors": 2, "window_ms": window, "slowmode_ms": slowmode,
            })
        };
        let group = group(json!({
            "type": "Thresholds", "name": "Busy", "channels": ["1"],
            "triggers": [trigger(3, 5_000, 5_000), trigger(6, 10_000, 30_000)],
        }));
        let now = 1_000_000_000;
        let mut channel = Watched::new("7".parse().unwrap(), now);
        send(&mut channel, 3, 1, now);
        assert_eq!(channel.assess(&group, 0, now).target, None);
        send(&mut channel, 1, 2, now);
        channel.add(UserId::new(9), now);
        assert_eq!(channel.assess(&group, 0, now).target, Some(5));
        send(&mut channel, 1, 1, now + 6_000);
        let busy = channel.assess(&group, 0, now + 6_000);
        assert_eq!((busy.target, busy.messages), (Some(30), 6));
        assert!(channel.assess(&group, 0, now + 30_000).is_calm);
    }

    #[test]
    fn learns_a_channels_pace() {
        let group = group(json!({
            "type": "Automatic", "name": "Busy", "channels": ["1"],
            "maximum_slowmode_ms": 10_000, "sensitivity": "Normal", "minimum_messages": 5,
        }));
        let mut now = 1_000_000_000;
        let mut channel = Watched::new("7".parse().unwrap(), now);
        send(&mut channel, 5, 3, now);
        assert_eq!(channel.assess(&group, 0, now).target, Some(2));
        // 60 messages a minute are normal here from now on.
        for _ in 0..20 {
            for _ in 0..60 {
                now += 1_000;
                send(&mut channel, 1, 1, now);
            }
            channel.assess(&group, 0, now);
        }
        let quiet = channel.assess(&group, 0, now);
        assert!(
            quiet.pace.is_some_and(|pace| (9.0..11.0).contains(&pace)),
            "{quiet:?}"
        );
        assert_eq!(quiet.target, None);
        send(&mut channel, 25, 3, now);
        assert_eq!(channel.assess(&group, 5, now).target, Some(10));
        assert_eq!(channel.assess(&group, 10, now).target, Some(10));
    }

    #[test]
    fn steps_down_to_where_it_started() {
        assert_eq!(step_down(30, 0), 15);
        assert_eq!(step_down(30, 20), 20);
        assert_eq!(step_down(2, 0), 0);
    }
}
