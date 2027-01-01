//! What channels were just like, which decides what's worth scanning when not everything can be.

use std::{
    collections::{HashMap, HashSet, VecDeque},
    sync::Arc,
};

use super::{
    queue::{FoundMedia, Job},
    risk::{compared_text, is_comparable, is_near_identical, is_word},
};
use crate::lib::{
    handling::IncomingMessage,
    utils::{Bounded, ChannelId, GuildId, MessageId, RoleId, UserId},
};

const SECOND: i64 = 1_000;
const MINUTE: i64 = 60 * SECOND;
const DAY: i64 = 86_400_000;

// Signs in a channel's last minute that something is going on.

/// The most channels whose last minute is remembered.
const MAX_CHANNELS: usize = 50_000;

/// The most messages of it.
const MAX_RECENT: usize = 50;

/// How many of the latest messages are looked at for shouting, and how many of them it takes.
const SHOUT_WINDOW: usize = 10;
const SHOUTS_TO_COUNT: usize = 3;

/// How much more messages than in the same time before make a burst.
const BURST: i64 = 5 * SECOND;
const BURST_MORE: usize = 5;

/// How many replies to one message are a pile-on.
const PILE_ON: usize = 3;

/// How soon after sending a message an edit looks like hiding something.
pub const QUICK_EDIT: i64 = MINUTE;

struct Heard {
    author_id: UserId,
    text: Vec<u16>,
    is_shout: bool,
    reply_to: Option<MessageId>,
    at: i64,
}

#[derive(Default)]
struct Minute {
    heard: VecDeque<Heard>,
    /// When a message was last edited right after it was sent.
    edited_at: i64,
}

/// What stands out in a channel.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Signs {
    pub is_shouting: bool,
    pub is_copied: bool,
    pub is_burst: bool,
    pub is_pile_on: bool,
    pub is_edited: bool,
}

pub struct ChannelPulse(Bounded<ChannelId, Minute>);

impl Default for ChannelPulse {
    fn default() -> Self {
        Self(Bounded::new(MAX_CHANNELS))
    }
}

/// Whether a text has a word in capitals. Longer ones are usually a code or a laugh.
fn is_shouted(text: &str) -> bool {
    let mut words = text.split(|character| !is_word(character));
    words.any(|word| {
        (3..=11).contains(&word.chars().count()) && word.chars().all(char::is_uppercase)
    })
}

impl ChannelPulse {
    pub fn edited(&mut self, channel_id: ChannelId, now: i64) {
        if let Some(minute) = self.0.get(&channel_id) {
            minute.edited_at = now;
        }
    }

    pub fn sweep(&mut self, now: i64) {
        self.0.retain(|_, minute| {
            minute.heard.retain(|heard| heard.at > now - MINUTE);
            !minute.heard.is_empty()
        });
    }

    /// Hears a message.
    pub fn message(
        &mut self,
        channel_id: ChannelId,
        author_id: UserId,
        text: &str,
        reply_to: Option<MessageId>,
        now: i64,
    ) -> Signs {
        let minute = self.0.entry(channel_id, Minute::default);
        let heard = &mut minute.heard;
        heard.retain(|heard| heard.at > now - MINUTE);
        let compared = compared_text(text);
        let is_copied = is_comparable(&compared)
            && heard.iter().any(|other| {
                other.author_id != author_id && is_near_identical(&compared, &other.text)
            });
        heard.push_back(Heard {
            author_id,
            text: compared,
            is_shout: is_shouted(text),
            reply_to,
            at: now,
        });

        if heard.len() > MAX_RECENT {
            heard.pop_front();
        }

        let within = |from: i64, to: i64| {
            let heard = heard.iter();
            heard
                .filter(|other| other.at > now - from && other.at <= now - to)
                .count()
        };

        let latest = heard.iter().rev().take(SHOUT_WINDOW);
        let replies = heard.iter().filter(|other| other.reply_to == reply_to);

        Signs {
            is_shouting: latest.filter(|other| other.is_shout).count() >= SHOUTS_TO_COUNT,
            is_copied,
            is_burst: within(BURST, 0) >= within(2 * BURST, BURST) + BURST_MORE,
            is_pile_on: reply_to.is_some() && replies.count() >= PILE_ON,
            is_edited: minute.edited_at > now - MINUTE,
        }
    }
}

// How risky a message is, which decides what's scanned first.

const PRIORITY_RISK: f64 = 0.9;

/// How much its channel has to add for a message to be scanned whatever OpenAI thinks of it.
const ROUTED_AT: f64 = 0.25;

/// What's known about a message before it's read.
#[derive(Clone, Copy, Debug, Default)]
pub struct RiskInputs {
    pub has_media: bool,
    pub mentions_moderator: bool,
    pub signs: Signs,
    pub is_peaking: bool,
    /// How long ago its author joined, in milliseconds.
    pub joined_ago: Option<i64>,
    pub is_priority: bool,
}

#[derive(Clone, Debug, Default)]
pub struct Rating {
    /// From 0 to 1.
    pub risk: f64,
    pub is_routed: bool,
    /// Why it was picked, as cases show it.
    pub reasons: Vec<&'static str>,
    pub is_priority: bool,
    /// How much of what was flagged in its channel turned out to be nothing.
    pub false_share: f64,
}

pub fn rate_message(inputs: &RiskInputs) -> Rating {
    let signs = &inputs.signs;
    let in_channel = [
        ("moderator_mention", inputs.mentions_moderator, 0.2),
        ("shouting", signs.is_shouting, 0.1),
        ("copied", signs.is_copied, 0.15),
        ("burst", signs.is_burst, 0.15),
        ("pile_on", signs.is_pile_on, 0.1),
        ("quick_edit", signs.is_edited, 0.1),
        ("peak", inputs.is_peaking, 0.25),
    ];

    let in_channel = in_channel.iter().filter(|(_, applies, _)| *applies);
    let channel: f64 = in_channel.clone().map(|(_, _, weight)| weight).sum();
    let weigh = |applies: bool, weight: f64| if applies { weight } else { 0.0 };
    let risk = 0.2
        + channel
        + weigh(inputs.has_media, 0.15)
        + weigh(inputs.joined_ago.is_some_and(|ago| ago < DAY), 0.15)
        + weigh(inputs.is_priority, 0.4);
    let risk = if inputs.is_priority {
        risk.max(PRIORITY_RISK)
    } else {
        risk
    };
    let priority = inputs.is_priority.then_some("priority_member");

    Rating {
        risk: risk.min(1.0),
        is_routed: channel >= ROUTED_AT,
        reasons: priority
            .into_iter()
            .chain(in_channel.map(|(reason, ..)| *reason))
            .collect(),
        is_priority: inputs.is_priority,
        false_share: 0.0,
    }
}

// Sharing too few scans among a server's channels.

/// How much each minute moves what's known of a channel's traffic.
const RATE_WEIGHT: f64 = 0.4;

/// How much faster than evenly a day's scans may be used.
const PACE: f64 = 2.0;

/// How many more scans than messages a channel can have, so a sudden rush is still scanned.
const HEADROOM: f64 = 1.5;

/// The most of a server's scans that a channel's share moves by in a minute.
const STEP_SHARE: f64 = 0.25;

/// How much each minute leaves of a channel's picks and flags.
const FORGETTING: f64 = 0.99;

/// What a channel starts with, so one early flag doesn't decide everything.
const PRIOR_FLAGS: f64 = 1.0;
const PRIOR_PICKS: f64 = 20.0;

const FLAG_WEIGHT: f64 = 10.0;
const FALSE_DISCOUNT: f64 = 0.75;
const RISK_WEIGHT: f64 = 0.05;

const MAX_SAMPLED_CHANNELS: usize = 500;
const MAX_SERVERS: usize = 10_000;
const IDLE_MINUTES: i64 = 30;

/// How many scans a server has.
#[derive(Clone, Copy, Debug)]
pub struct Budget {
    pub per_minute: f64,
    pub per_day: f64,
}

/// How many of a channel's messages are scanned in a minute.
#[derive(Clone, Copy, Debug)]
pub struct ChannelShare {
    pub channel_id: ChannelId,
    pub messages: f64,
    pub scans: f64,
}

#[derive(Clone, Debug)]
struct Sampled {
    /// Messages a minute.
    rate: f64,
    is_measured: bool,
    /// Messages in this minute so far.
    count: f64,
    /// Scans a minute.
    share: f64,
    /// The usual risk of its messages.
    risk: f64,
    picks: f64,
    flags: f64,
    false_share: f64,
    used_in: i64,
}

struct Sampling {
    minute: i64,
    channels: Bounded<ChannelId, Sampled>,
    day: i64,
    /// Scans the day has used.
    spent: f64,
    /// Scans there are for this minute.
    scans: f64,
    priority_rate: f64,
    priority_count: f64,
}

pub struct Sampler(Bounded<GuildId, Sampling>);

impl Default for Sampler {
    fn default() -> Self {
        Self(Bounded::new(MAX_SERVERS))
    }
}

impl Sampler {
    /// Decides whether a message is scanned.
    ///
    /// # Arguments
    ///
    /// * `chance` - A random number from 0 to 1.
    pub fn pick(
        &mut self,
        guild_id: GuildId,
        channel_id: ChannelId,
        rating: &Rating,
        budget: Budget,
        now: i64,
        chance: f64,
    ) -> bool {
        let server = self.server(guild_id, now);
        server.roll(budget, now);
        let new = Sampled {
            rate: 0.0,
            is_measured: false,
            count: 0.0,
            // A channel nothing is known of has room to be scanned until it's measured.
            share: (server.scans - server.priority_rate).max(0.0) * STEP_SHARE,
            risk: rating.risk,
            picks: 0.0,
            flags: 0.0,
            false_share: rating.false_share,
            used_in: server.minute,
        };

        let channel = server.channels.entry(channel_id, || new);
        let usual_risk = channel.risk;
        channel.count += 1.0;
        channel.used_in = server.minute;
        channel.false_share = rating.false_share;
        channel.risk = usual_risk * (1.0 - RISK_WEIGHT) + rating.risk * RISK_WEIGHT;
        if rating.is_priority {
            server.priority_count += 1.0;
            channel.picks += 1.0;
            return true;
        }

        // With the day's scans gone, the budget refuses them, and says so itself.
        if server.spent >= budget.per_day {
            return true;
        }

        let traffic = channel.rate.max(channel.count);
        let relative = if usual_risk > 0.0 {
            rating.risk / usual_risk
        } else {
            1.0
        };
        let is_picked = channel.share >= traffic || chance < channel.share / traffic * relative;
        if is_picked {
            channel.picks += 1.0;
        }

        is_picked
    }

    /// Counts something found in a channel.
    pub fn flagged(&mut self, guild_id: GuildId, channel_id: ChannelId) {
        let server = self.0.get(&guild_id);
        if let Some(channel) = server.and_then(|server| server.channels.get(&channel_id)) {
            channel.flags += 1.0;
        }
    }

    /// Notes how many of the day's scans are used.
    pub fn spent(&mut self, guild_id: GuildId, scans: i64, now: i64) {
        let server = self.server(guild_id, now);
        server.day = now.div_euclid(DAY);
        server.spent = scans as f64;
    }

    /// Gets how a server's scans are shared, busiest channel first.
    pub fn shares(&mut self, guild_id: GuildId) -> Vec<ChannelShare> {
        let mut shares = Vec::new();
        if let Some(server) = self.0.get(&guild_id) {
            server.channels.retain(|id, channel| {
                if channel.is_measured && channel.rate >= 0.5 {
                    shares.push(ChannelShare {
                        channel_id: *id,
                        messages: channel.rate,
                        scans: channel.share.min(channel.rate),
                    });
                }
                true
            });
        }

        shares.sort_by(|first, second| second.messages.total_cmp(&first.messages));

        shares
    }

    pub fn forget(&mut self, guild_id: GuildId) {
        self.0.remove(&guild_id);
    }

    fn server(&mut self, guild_id: GuildId, now: i64) -> &mut Sampling {
        self.0.entry(guild_id, || Sampling {
            minute: -1,
            channels: Bounded::new(MAX_SAMPLED_CHANNELS),
            day: now.div_euclid(DAY),
            spent: 0.0,
            scans: 0.0,
            priority_rate: 0.0,
            priority_count: 0.0,
        })
    }
}

impl Sampling {
    /// Brings what's measured up to this minute.
    fn roll(&mut self, budget: Budget, now: i64) {
        let day = now.div_euclid(DAY);
        if day != self.day {
            self.day = day;
            self.spent = 0.0;
        }

        let minute = now.div_euclid(MINUTE);
        if minute == self.minute {
            return;
        }

        let passed = match self.minute {
            ..0 => 0,
            last => minute - last,
        };
        let minutes_left = ((day + 1) * DAY - now) as f64 / MINUTE as f64;
        self.minute = minute;
        let today = (budget.per_day - self.spent).max(0.0) * PACE / minutes_left.max(1.0);
        self.scans = budget.per_minute.min(today);
        if passed == 0 {
            return;
        }

        let blend = |rate: f64, count: f64| rate * (1.0 - RATE_WEIGHT) + count * RATE_WEIGHT;
        let empty = (1.0 - RATE_WEIGHT).powf((passed - 1) as f64);
        self.priority_rate = blend(self.priority_rate, self.priority_count) * empty;
        self.priority_count = 0.0;
        let forgetting = FORGETTING.powf(passed as f64);
        self.channels.retain(|_, channel| {
            if minute - channel.used_in > IDLE_MINUTES {
                return false;
            }

            let rate = if channel.is_measured {
                blend(channel.rate, channel.count)
            } else {
                channel.count
            };
            channel.rate = rate * empty;
            channel.is_measured = true;
            channel.count = 0.0;
            channel.picks *= forgetting;
            channel.flags *= forgetting;

            true
        });
        self.share_scans();
    }

    /// Shares this minute's scans by how busy channels are and how much was found in each.
    fn share_scans(&mut self) {
        let available = (self.scans - self.priority_rate).max(0.0);
        let mut weighed = Vec::new();
        self.channels.retain(|id, channel| {
            let found = (channel.flags + PRIOR_FLAGS) / (channel.picks + PRIOR_PICKS);
            let weight = channel.rate.max(1.0).sqrt()
                * (1.0 + FLAG_WEIGHT * found)
                * (1.0 - FALSE_DISCOUNT * channel.false_share);
            weighed.push((*id, weight, channel.rate * HEADROOM + 1.0));
            true
        });
        weighed.sort_by(|(_, first, wants), (_, second, others)| {
            (wants / first).total_cmp(&(others / second))
        });

        let step = (available * STEP_SHARE).max(1.0);
        let mut left = available;
        let mut weights: f64 = weighed.iter().map(|(_, weight, _)| weight).sum();
        let mut targets = HashMap::new();
        for (id, weight, wants) in weighed {
            let target = if weights > 0.0 {
                wants.min(left * weight / weights)
            } else {
                0.0
            };
            left -= target;
            weights -= weight;
            targets.insert(id, target);
        }

        let mut total = 0.0;
        self.channels.retain(|id, channel| {
            let target = targets.get(id).copied().unwrap_or_default();
            channel.share += (target - channel.share).clamp(-step, step);
            total += channel.share;
            true
        });

        // Steps downward can lag a budget that shrank.
        if total > available && total > 0.0 {
            self.channels.retain(|_, channel| {
                channel.share *= available / total;
                true
            });
        }
    }
}

// Messages kept as context for those after them.

/// A message as context for another.
#[derive(Clone, Debug)]
pub struct ContextMessage {
    pub id: Option<MessageId>,
    pub author_id: UserId,
    pub text: Option<String>,
    pub attachment_count: usize,
    /// Its author's roles when it arrived, or none when they aren't known.
    pub role_ids: Option<Vec<RoleId>>,
}

const KEPT_PER_CHANNEL: usize = 25;
const MAX_KEPT_CHANNELS: usize = 10_000;

/// Each channel's latest messages.
pub struct ChannelHistory(Bounded<ChannelId, VecDeque<ContextMessage>>);

impl Default for ChannelHistory {
    fn default() -> Self {
        Self(Bounded::new(MAX_KEPT_CHANNELS))
    }
}

impl ChannelHistory {
    pub fn record(&mut self, channel_id: ChannelId, message: ContextMessage) {
        let messages = self.0.entry(channel_id, VecDeque::new);
        messages.push_back(message);
        if messages.len() > KEPT_PER_CHANNEL {
            messages.pop_front();
        }
    }

    pub fn find(&mut self, channel_id: ChannelId, id: MessageId) -> Option<&mut ContextMessage> {
        let messages = self.0.get(&channel_id)?;
        messages.iter_mut().find(|message| message.id == Some(id))
    }

    /// Gets what was said before a message, oldest first.
    pub fn before(&mut self, channel_id: ChannelId, id: MessageId) -> Vec<ContextMessage> {
        let Some(messages) = self.0.get(&channel_id) else {
            return Vec::new();
        };
        let end = messages.iter().position(|message| message.id == Some(id));
        messages.iter().take(end.unwrap_or(0)).cloned().collect()
    }

    pub fn forget(&mut self, channel_id: ChannelId, id: MessageId) {
        if let Some(messages) = self.0.get(&channel_id) {
            messages.retain(|message| message.id != Some(id));
        }
    }
}

// Embeds that Discord adds to a message after it was sent.

const MAX_WATCHED: usize = 10_000;
const WATCHED_FOR: i64 = 5 * MINUTE;

struct Watched {
    job: Arc<Job>,
    urls: HashSet<String>,
    /// Media it has besides emojis.
    items: usize,
    unreadable: usize,
    since: i64,
}

pub struct LateEmbeds(Bounded<MessageId, Watched>);

impl Default for LateEmbeds {
    fn default() -> Self {
        Self(Bounded::new(MAX_WATCHED))
    }
}

impl LateEmbeds {
    /// # Arguments
    ///
    /// * `unreadable` - How many of the embeds it came with can't be read.
    pub fn watch(&mut self, id: MessageId, job: &Arc<Job>, unreadable: usize, now: i64) {
        let media = job.media();
        let items = media.items.iter();
        let watched = Watched {
            job: Arc::clone(job),
            urls: items.clone().map(|item| item.url.clone()).collect(),
            items: items.filter(|item| item.source != "emoji").count(),
            unreadable,
            since: now,
        };

        self.0.insert(id, watched);
    }

    pub fn forget(&mut self, id: MessageId) {
        self.0.remove(&id);
    }

    /// Notes which scan later embeds may still join.
    pub fn follow(&mut self, id: MessageId, job: &Arc<Job>) {
        if let Some(watched) = self.0.get(&id) {
            watched.job = Arc::clone(job);
        }
    }

    /// Takes what embeds added to a message. It joins the message's scan if that's still waiting.
    ///
    /// # Returns
    ///
    /// A scan of its own, when the message's has started.
    pub fn take(
        &mut self,
        id: MessageId,
        found: FoundMedia,
        limit: usize,
        now: i64,
    ) -> Option<Job> {
        let watched = self.0.get(&id)?;
        if now - watched.since >= WATCHED_FOR {
            self.0.remove(&id);
            return None;
        }

        let mut fresh = found.items;
        fresh.retain(|item| !watched.urls.contains(&item.url));
        let urls: Vec<_> = fresh.iter().map(|item| item.url.clone()).collect();
        let count = fresh.len();

        fresh.truncate(limit.saturating_sub(watched.items));
        let unreadable = found.unchecked.saturating_sub(watched.unreadable);
        let unchecked = unreadable + count - fresh.len();
        if fresh.is_empty() && unchecked == 0 {
            return None;
        }

        watched.urls.extend(urls);
        watched.items += fresh.len();
        watched.unreadable += unreadable;
        let added = FoundMedia {
            items: fresh,
            unchecked,
        };
        let added = watched.job.add_media(added)?;

        Some(Job {
            is_follow_up: true,
            enqueued_at: now,
            ..watched.job.again(added)
        })
    }
}

// Messages scanned again.

/// How often one message's edits are scanned.
pub const EDIT_WINDOW: i64 = MINUTE;

/// How often a channel's passed-over messages are looked at again, and how many at once.
pub const HOT_WINDOW: i64 = 5 * MINUTE;
const HOT_BATCH: usize = 10;

const MAX_EDITS: usize = 10_000;
const MAX_PENDING: usize = 1_000;

struct Edited {
    next_at: i64,
    pending: Option<Arc<IncomingMessage>>,
}

/// Lets each message's edits through once in a while, and keeps the newest of the rest.
pub struct EditThrottle(Bounded<MessageId, Edited>);

impl Default for EditThrottle {
    fn default() -> Self {
        Self(Bounded::new(MAX_EDITS))
    }
}

impl EditThrottle {
    /// # Returns
    ///
    /// Whether the edit can be scanned now.
    pub fn offer(&mut self, message: &Arc<IncomingMessage>, now: i64) -> bool {
        let known = self.0.get(&message.id);
        let (waits, holds) = known.map_or((false, false), |known| {
            (
                known.next_at > now || known.pending.is_some(),
                known.pending.is_some(),
            )
        });
        if !waits {
            let edited = Edited {
                next_at: now + EDIT_WINDOW,
                pending: None,
            };
            self.0.insert(message.id, edited);
            return true;
        }

        let has_room = holds || self.pending() < MAX_PENDING;
        if has_room && let Some(known) = self.0.get(&message.id) {
            known.pending = Some(Arc::clone(message));
        }

        false
    }

    fn pending(&mut self) -> usize {
        let mut count = 0;
        self.0.retain(|_, edited| {
            count += usize::from(edited.pending.is_some());
            true
        });
        count
    }

    /// Takes the edits whose turn has come.
    pub fn due(&mut self, now: i64) -> Vec<Arc<IncomingMessage>> {
        let mut due = Vec::new();
        self.0.retain(|_, edited| {
            if edited.next_at > now {
                return true;
            }
            let pending = edited.pending.take();
            edited.next_at = now + EDIT_WINDOW;
            let goes_on = pending.is_some();
            due.extend(pending);
            goes_on
        });
        due
    }

    pub fn forget(&mut self, id: MessageId) {
        self.0.remove(&id);
    }
}

const HELD_FOR: i64 = 10 * MINUTE;
const RESTS_FOR: i64 = 10 * SECOND;
const MAX_PASSED_CHANNELS: usize = 500;
const MAX_PASSED: usize = 20;

/// Messages that weren't scanned, in case their channel turns heated.
pub struct PassedOver(Bounded<ChannelId, VecDeque<(i64, Arc<Job>)>>);

impl Default for PassedOver {
    fn default() -> Self {
        Self(Bounded::new(MAX_PASSED_CHANNELS))
    }
}

/// Whether it waited a moment, so nobody can have it scanned at once by heating the channel.
fn is_ripe(at: i64, now: i64) -> bool {
    at <= now - RESTS_FOR && at > now - HELD_FOR
}

impl PassedOver {
    pub fn add(&mut self, channel_id: ChannelId, job: Arc<Job>, now: i64) {
        let held = self.0.entry(channel_id, VecDeque::new);
        held.retain(|(at, _)| *at > now - HELD_FOR);
        held.push_back((now, job));
        if held.len() > MAX_PASSED {
            held.pop_front();
        }
    }

    pub fn has(&mut self, channel_id: ChannelId, now: i64) -> bool {
        let held = self.0.get(&channel_id);
        held.is_some_and(|held| held.iter().any(|(at, _)| is_ripe(*at, now)))
    }

    pub fn take(&mut self, channel_id: ChannelId, now: i64) -> Vec<Arc<Job>> {
        let Some(held) = self.0.get(&channel_id) else {
            return Vec::new();
        };

        let ripe = held.iter().filter(|(at, _)| is_ripe(*at, now)).count();
        let mut skipped = ripe.saturating_sub(HOT_BATCH);
        let mut taken = Vec::new();
        held.retain(|(at, job)| {
            if !is_ripe(*at, now) {
                return true;
            }
            if skipped > 0 {
                skipped -= 1;
                return true;
            }

            taken.push(Arc::clone(job));

            false
        });

        taken
    }

    pub fn forget(&mut self, channel_id: ChannelId, id: MessageId) {
        if let Some(held) = self.0.get(&channel_id) {
            held.retain(|(_, job)| job.message_id() != Some(id));
        }
    }

    pub fn sweep(&mut self, now: i64) {
        self.0.retain(|_, held| {
            held.retain(|(at, _)| *at > now - HELD_FOR);
            !held.is_empty()
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const SERVER: GuildId = GuildId::new(1);
    const BUSY: ChannelId = ChannelId::new(1);
    const QUIET: ChannelId = ChannelId::new(2);

    #[test]
    fn notices_what_stands_out() {
        let mut pulse = ChannelPulse::default();
        let mut say = |author: u64, text: &str, reply_to: Option<u64>, at: i64| {
            let reply_to = reply_to.map(MessageId::new);
            pulse.message(BUSY, UserId::new(author), text, reply_to, 1_000_000 + at)
        };
        assert_eq!(say(1, "STOP that", Some(9), 0), Signs::default());
        assert_eq!(say(2, "WHAT is this", Some(9), 20_000), Signs::default());

        let signs = say(3, "no, YOU stop", Some(9), 40_000);
        assert!(signs.is_shouting && signs.is_pile_on && !signs.is_burst);
        assert!(!say(3, "buy my things here", None, 41_000).is_copied);
        assert!(say(4, "Buy my things here!", None, 42_000).is_copied);
        assert!(!is_shouted("AAAAAAAAAAAAAA") && !is_shouted("ABC1") && !is_shouted("OK"));
    }

    #[test]
    fn rates_what_a_channel_adds() {
        let inputs = RiskInputs {
            mentions_moderator: true,
            has_media: true,
            signs: Signs {
                is_edited: true,
                ..Signs::default()
            },
            ..RiskInputs::default()
        };

        let rating = rate_message(&inputs);
        assert!((rating.risk - 0.65).abs() < 1e-9 && rating.is_routed);
        assert_eq!(rating.reasons, ["moderator_mention", "quick_edit"]);
    }

    #[test]
    fn leaves_quiet_channels_room() {
        let mut sampler = Sampler::default();
        let budget = Budget {
            per_minute: 20.0,
            per_day: 1_000_000.0,
        };
        let rating = rate_message(&RiskInputs::default());
        let mut busy = 0;
        let mut quiet = 0;
        for minute in 0..30 {
            for message in 0..200 {
                let now = minute * MINUTE + message;
                let chance = (message % 100) as f64 / 100.0;
                let mut pick =
                    |channel| sampler.pick(SERVER, channel, &rating, budget, now, chance);
                busy += usize::from(pick(BUSY) && minute >= 10);
                if message < 2 {
                    quiet += usize::from(pick(QUIET) && minute >= 10);
                }
            }
        }

        // 20 minutes of 200 and 2 messages, with 20 scans each.
        assert_eq!(quiet, 40);
        assert!((200..=400).contains(&busy), "{busy}");
    }
}
