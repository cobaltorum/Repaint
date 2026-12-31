//! Slows down channels that get busy, and speeds them up again.

mod channel;
mod queries;

use std::{
    collections::HashMap,
    sync::{
        Arc, Mutex, MutexGuard, PoisonError,
        atomic::{AtomicBool, Ordering},
    },
};

use jiff::Timestamp;
use repaint_config::slowmode::SlowmodeGroup;
use repaint_responses::{Object, Rendered};
use repaint_text::format_duration;
use serde_json::json;
use twilight_model::guild::Permissions;

use crate::{
    app::App,
    cache::channel::Channel,
    handling::{Failure, IncomingMessage, Place},
    ids::{ChannelId, GuildId},
    settings::GuildSettings,
    text::shorten,
    variables::object,
};
use channel::{Assessment, Watched, step_down};

/// How long an automatic group has to stay busy first, in milliseconds.
const SUSTAINED: i64 = 3_000;

/// The shortest time between two raises of an automatic group.
const RAISE_EVERY: i64 = 10_000;

/// How often a busy channel is looked at.
const CHECK_EVERY: i64 = 1_000;

/// How long a quiet channel's pace is remembered.
const IDLE_AFTER: i64 = 6 * 60 * 60 * 1_000;

/// People who can change slowmode, or don't have any.
const EXEMPT: Permissions = Permissions::MANAGE_MESSAGES.union(Permissions::MANAGE_CHANNELS);

/// A slowmode that Repaint set, in seconds.
#[derive(Clone, Copy, Debug)]
struct Raised {
    /// What it was before.
    original: u32,
    current: u32,
    changed_at: Timestamp,
}

#[derive(Default)]
pub struct Slowmodes {
    channels: Mutex<HashMap<ChannelId, Watched>>,
    /// Whether the ones from before the last start are known.
    is_loaded: AtomicBool,
}

/// Keeps others from changing a channel's slowmode until it's dropped.
struct Changing {
    app: Arc<App>,
    id: ChannelId,
}

impl Drop for Changing {
    fn drop(&mut self) {
        if let Some(channel) = self.app.slowmodes.lock().get_mut(&self.id) {
            channel.is_changing = false;
        }
    }
}

impl Slowmodes {
    fn lock(&self) -> MutexGuard<'_, HashMap<ChannelId, Watched>> {
        self.channels.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn set_raised(&self, id: ChannelId, raised: Option<Raised>) {
        if let Some(channel) = self.lock().get_mut(&id) {
            channel.raised = raised;
            channel.busy_since = None;
            channel.calm_since = None;
        }
    }

    /// Decides whether a channel that just got a message needs a higher slowmode. If so, nobody
    /// else changes it until it's done.
    fn check(
        &self,
        id: ChannelId,
        group: &SlowmodeGroup,
        current: u32,
        now: i64,
    ) -> Option<(Assessment, u32)> {
        let mut channels = self.lock();
        let channel = channels.get_mut(&id)?;
        if channel.is_changing || now - channel.checked_at < CHECK_EVERY {
            return None;
        }
        channel.checked_at = now;
        let busy = channel.assess(group, current, now);
        let Some(target) = busy.target else {
            channel.busy_since = None;
            return None;
        };
        // Its own rules apply at once, but the automatic ones go up slowly.
        if matches!(group, SlowmodeGroup::Automatic(_)) {
            let since = *channel.busy_since.get_or_insert(now);
            let raised_at = channel
                .raised
                .map(|raised| raised.changed_at.as_millisecond());
            if now - since < SUSTAINED || raised_at.is_some_and(|at| now - at < RAISE_EVERY) {
                return None;
            }
        }
        if target <= current {
            return None;
        }
        channel.is_changing = true;
        Some((busy, target))
    }
}

fn find_group(settings: &GuildSettings, id: ChannelId) -> Option<&SlowmodeGroup> {
    let mut groups = settings.data.adaptive_slowmode.groups.iter();
    groups.find(|group| {
        let channels = &group.channels().channels;
        channels.iter().any(|channel| channel.parse() == Ok(id))
    })
}

/// Loads the slowmodes set before the last start, and lowers those of calm channels.
pub async fn lower_all(app: &Arc<App>) -> Result<(), Failure> {
    let own = &app.slowmodes;
    if !own.is_loaded.load(Ordering::Relaxed) {
        let mut connection = app.database.get().await?;
        let saved = queries::all(&mut connection).await?;
        let now = Timestamp::now().as_millisecond();
        let mut channels = own.lock();
        for (id, guild_id, raised) in saved {
            let channel = channels.entry(id);
            let channel = channel.or_insert_with(|| Watched::new(guild_id, now));
            channel.raised.get_or_insert(raised);
        }
        own.is_loaded.store(true, Ordering::Relaxed);
    }

    let now = Timestamp::now().as_millisecond();
    let raised: Vec<_> = {
        let mut channels = own.lock();
        channels.retain(|_, channel| channel.raised.is_some() || !channel.is_idle(now, IDLE_AFTER));
        let raised = channels
            .iter()
            .filter(|(_, channel)| channel.raised.is_some());
        raised
            .map(|(id, channel)| (*id, channel.guild_id))
            .collect()
    };
    for (id, guild_id) in raised {
        // Servers that aren't here may be unavailable, or belong to another copy of Repaint.
        if app.cache.guild(guild_id).is_none() {
            continue;
        }
        if let Err(failure) = app.lower_if_calm(guild_id, id).await {
            let place = Place {
                channel_id: Some(id),
                ..Place::server(guild_id)
            };
            app.report(&failure, "Lower an adaptive slowmode.", place);
        }
    }
    Ok(())
}

impl App {
    /// Counts a message, and slows its channel down if it's busy.
    pub fn count_message(
        self: &Arc<Self>,
        settings: &Arc<GuildSettings>,
        message: &IncomingMessage,
    ) {
        let (guild_id, id) = (message.guild_id, message.channel_id);
        let Some(group) = find_group(settings, id) else {
            return;
        };
        if message.webhook_id.is_some() || !message.is_ordinary() {
            return;
        }
        let member = message.member.as_deref();
        let permissions =
            member.and_then(|member| self.cache.channel_permissions(guild_id, id, member));
        if permissions.is_some_and(|own| own.intersects(EXEMPT)) {
            return;
        }
        let now = Timestamp::now().as_millisecond();
        let mut channels = self.slowmodes.lock();
        let channel = channels.entry(id);
        let channel = channel.or_insert_with(|| Watched::new(guild_id, now));
        channel.add(message.author.id, now);
        drop(channels);

        let Some(channel) = self.cache.channel(guild_id, id) else {
            return;
        };
        let current = channel.rate_limit_per_user.unwrap_or_default();
        let Some((busy, target)) = self.slowmodes.check(id, group, current, now) else {
            return;
        };
        let changing = Changing {
            app: Arc::clone(self),
            id,
        };
        let (app, settings) = (Arc::clone(self), Arc::clone(settings));
        self.tasks.spawn(async move {
            let raised = app.raise(&settings, &channel, &busy, current, target);
            if let Err(failure) = raised.await {
                let place = Place {
                    channel_id: Some(id),
                    ..Place::server(guild_id)
                };
                app.report(&failure, "Raise an adaptive slowmode.", place);
            }
            drop(changing);
        });
    }

    async fn raise(
        &self,
        settings: &GuildSettings,
        channel: &Channel,
        busy: &Assessment,
        current: u32,
        target: u32,
    ) -> Result<(), Failure> {
        let (guild_id, id) = (settings.id, channel.id);
        let group = find_group(settings, id);
        let people = match busy.authors {
            1 => "person",
            _ => "people",
        };
        let why = format!(
            "{} messages from {} different {people} in the last {} seconds, {}. Slowmode raised \
             from {} to {}; it goes back down once the channel calms down.",
            busy.messages,
            busy.authors,
            busy.window,
            busy.cause,
            describe(current),
            describe(target)
        );
        if !self.set_slowmode(guild_id, id, target, group, &why).await {
            return Ok(());
        }
        let before = self.slowmodes.lock().get(&id).and_then(|own| own.raised);
        let raised = Raised {
            original: before.map_or(current, |raised| raised.original),
            current: target,
            changed_at: Timestamp::now(),
        };
        self.slowmodes.set_raised(id, Some(raised));
        let mut connection = self.database.get().await?;
        queries::save(&mut connection, guild_id, id, raised).await?;
        drop(connection);

        if before.is_none() {
            let mut variables = change_variables(channel, group, target, current, raised.original);
            variables.extend(object!({
                "message_count": busy.messages,
                "author_count": busy.authors,
                "window_seconds": busy.window,
                "normal_pace": busy.pace.map(f64::round),
            }));
            self.tell_channel(settings, id, "adaptive_slowmode.raised", variables)
                .await?;
        }
        Ok(())
    }

    /// Lowers a channel's slowmode by a step if it has been calm for long enough. A channel
    /// that isn't in a group anymore goes back to what it was.
    async fn lower_if_calm(
        self: &Arc<Self>,
        guild_id: GuildId,
        id: ChannelId,
    ) -> Result<(), Failure> {
        let settings = self.settings.guild(guild_id).await?;
        let group = find_group(&settings, id);
        let calm_period = settings.data.adaptive_slowmode.calm_period_ms;
        let now = Timestamp::now();
        let (raised, target) = {
            let mut channels = self.slowmodes.lock();
            let Some(channel) = channels.get_mut(&id).filter(|own| !own.is_changing) else {
                return Ok(());
            };
            let Some(raised) = channel.raised else {
                return Ok(());
            };
            let mut target = raised.original;
            if let Some(group) = group {
                let now = now.as_millisecond();
                if !channel.assess(group, raised.current, now).is_calm {
                    channel.calm_since = None;
                    return Ok(());
                }
                let since = *channel.calm_since.get_or_insert(now);
                if now - since.max(raised.changed_at.as_millisecond()) < calm_period {
                    return Ok(());
                }
                target = step_down(raised.current, raised.original);
            }
            channel.is_changing = true;
            (raised, target)
        };
        let _changing = Changing {
            app: Arc::clone(self),
            id,
        };

        let why = why_lower(group.is_some(), raised, target, calm_period);
        if !self.set_slowmode(guild_id, id, target, group, &why).await {
            return Ok(());
        }
        let is_restored = target == raised.original;
        let left = (!is_restored).then_some(Raised {
            current: target,
            changed_at: now,
            ..raised
        });
        self.slowmodes.set_raised(id, left);
        let mut connection = self.database.get().await?;
        match left {
            Some(raised) => queries::save(&mut connection, guild_id, id, raised).await?,
            None => queries::forget(&mut connection, id).await?,
        }
        drop(connection);

        let channel = self.cache.channel(guild_id, id);
        if let Some(channel) = channel.filter(|_| is_restored && group.is_some()) {
            let variables =
                change_variables(&channel, group, target, raised.current, raised.original);
            self.tell_channel(&settings, id, "adaptive_slowmode.restored", variables)
                .await?;
        }
        Ok(())
    }

    /// Leaves a slowmode alone once someone else changes it.
    pub async fn slowmode_changed(&self, channel: &Channel) -> Result<(), Failure> {
        let current = channel.rate_limit_per_user.unwrap_or_default();
        {
            let mut channels = self.slowmodes.lock();
            let Some(own) = channels.get_mut(&channel.id) else {
                return Ok(());
            };
            // While Repaint changes it, this is about its own change.
            let is_own = own.is_changing || own.raised.is_none_or(|own| own.current == current);
            if is_own {
                return Ok(());
            }
            own.raised = None;
            own.calm_since = None;
        }
        let mut connection = self.database.get().await?;
        queries::forget(&mut connection, channel.id).await?;
        Ok(())
    }

    /// Sets a channel's slowmode, or reports why that didn't work.
    async fn set_slowmode(
        &self,
        guild_id: GuildId,
        id: ChannelId,
        seconds: u32,
        group: Option<&SlowmodeGroup>,
        why: &str,
    ) -> bool {
        let source = group.map(|group| format!(", group \"{}\"", group.channels().name));
        let reason = format!("Adaptive slowmode{}: {why}", source.unwrap_or_default());
        let reason = shorten(&reason, 512);
        let changes = json!({ "rate_limit_per_user": seconds });
        let changed = self
            .discord
            .edit_channel(guild_id, id, &changes, Some(&reason));
        let Err(error) = changed.await else {
            return true;
        };
        let place = Place {
            channel_id: Some(id),
            ..Place::server(guild_id)
        };
        let operation = "Change a channel's adaptive slowmode.";
        self.report(&error.into(), operation, place);
        false
    }

    async fn tell_channel(
        &self,
        settings: &GuildSettings,
        id: ChannelId,
        key: &str,
        variables: Object,
    ) -> Result<(), Failure> {
        let Rendered::Ready { body, .. } = settings.render(key, variables)? else {
            return Ok(());
        };
        if let Err(error) = self.discord.create_message(id, &body, &[]).await {
            let place = Place {
                channel_id: Some(id),
                ..Place::server(settings.id)
            };
            self.report(&error.into(), "Send an adaptive slowmode notice.", place);
        }
        Ok(())
    }
}

fn describe(seconds: u32) -> String {
    match seconds {
        0 => "off".to_owned(),
        seconds => format_duration(f64::from(seconds) * 1_000.0),
    }
}

/// Explains a lower slowmode in Discord's audit log.
fn why_lower(is_in_group: bool, raised: Raised, target: u32, calm_period: i64) -> String {
    let original = describe(raised.original);
    let restored = match raised.original {
        0 => "slowmode is off again, as it was before Repaint raised it.".to_owned(),
        _ => format!("slowmode is back to {original}, what it was before Repaint raised it."),
    };
    if !is_in_group {
        return format!("this channel is no longer in an adaptive slowmode group, so {restored}");
    }
    let calm = format_duration(calm_period as f64);
    if target == raised.original {
        return format!("the channel has been calm for {calm}, so {restored}");
    }
    format!(
        "the channel has been calm for {calm}, so slowmode was lowered from {} to {}. It keeps \
         stepping down while the channel stays calm, until it's back to {original}.",
        describe(raised.current),
        describe(target)
    )
}

fn change_variables(
    channel: &Channel,
    group: Option<&SlowmodeGroup>,
    seconds: u32,
    previous: u32,
    original: u32,
) -> Object {
    let id = channel.id;
    let name = channel.name.as_deref().filter(|name| !name.is_empty());
    let mode = match group {
        Some(SlowmodeGroup::Automatic(_)) => "Automatic",
        Some(SlowmodeGroup::Thresholds(_)) => "Thresholds",
        None => "Removed",
    };
    object!({
        "channel_id": id,
        "channel_mention": format!("<#{id}>"),
        "channel_name": name.map_or_else(|| id.to_string(), str::to_owned),
        "slowmode_seconds": seconds,
        "slowmode": describe(seconds),
        "original_seconds": original,
        "original_slowmode": describe(original),
        "group_name": group.map_or("Removed", |group| &group.channels().name),
        "slowmode_mode": mode,
        "previous_seconds": previous,
        "previous_slowmode": describe(previous),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testing::{CHANNEL, GUILD, change_settings, message, scene};

    #[tokio::test]
    async fn slows_down_and_speeds_up() {
        let scene = scene("adaptive_slowmode").await;
        change_settings(&scene.app, |data| {
            data["adaptive_slowmode"] = json!({
                "calm_period_ms": 30_000,
                "groups": [{
                    "type": "Thresholds", "name": "Busy", "channels": [CHANNEL],
                    "triggers": [{
                        "messages": 3, "authors": 2, "window_ms": 1_000, "slowmode_ms": 10_000,
                    }],
                }],
            });
        })
        .await;
        let place = format!("PATCH channels/{CHANNEL}");
        let channel = |seconds: u32| {
            json!({
                "id": CHANNEL, "guild_id": GUILD, "type": 0, "name": "general",
                "rate_limit_per_user": seconds,
            })
        };
        scene.discord.answer(&place, 200, channel(10));
        let send = async |author: &str| {
            let mut sent = message("hello", &[]);
            sent["author"]["id"] = json!(author);
            scene.happens("MESSAGE_CREATE", sent).await
        };
        let id: ChannelId = CHANNEL.parse().unwrap();
        let again = || {
            if let Some(channel) = scene.app.slowmodes.lock().get_mut(&id) {
                channel.checked_at = 0;
            }
        };
        send("400000000000000011").await;
        again();
        send("400000000000000012").await;
        again();
        let asked = send("400000000000000012").await;
        let changed = asked.iter().find(|asked| asked.what == place).unwrap();
        assert_eq!(changed.body["rate_limit_per_user"], 10);
        assert!(
            asked.iter().any(|asked| asked.what.starts_with("POST")),
            "{asked:?}"
        );

        // It's calm, but not for long enough yet.
        lower_all(&scene.app).await.unwrap();
        assert!(scene.discord.asked().is_empty());
        let earlier = Timestamp::now() - std::time::Duration::from_secs(60);
        if let Some(channel) = scene.app.slowmodes.lock().get_mut(&id) {
            *channel = Watched::new(channel.guild_id, earlier.as_millisecond());
            channel.calm_since = Some(earlier.as_millisecond());
            channel.raised = Some(Raised {
                original: 0,
                current: 2,
                changed_at: earlier,
            });
        }
        scene.discord.answer(&place, 200, channel(0));
        lower_all(&scene.app).await.unwrap();
        let asked = scene.discord.asked();
        assert_eq!(asked[0].body["rate_limit_per_user"], 0, "{asked:?}");
        let mut connection = scene.app.database.get().await.unwrap();
        assert!(queries::all(&mut connection).await.unwrap().is_empty());
    }
}
