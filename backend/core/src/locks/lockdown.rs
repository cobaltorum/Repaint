//! Locks or unlocks all the channels a server chose for it.

use std::sync::Arc;

use super::{LockRequest, Outcome, queries};
use crate::{
    app::App,
    audit_log::{Action, Event},
    error_log::{Problem, Report},
    handling::{Failure, Place, Replier, Reply},
    ids::ChannelId,
    settings::GuildSettings,
    variables::{member_variables, object, seconds},
};
use repaint_responses::Rendered;

/// The most channels a message lists.
const LISTED: usize = 20;

/// What to do with a server's channels.
#[derive(Clone, Copy, Debug)]
pub struct Lockdown {
    /// Whether they're locked rather than unlocked.
    pub is_start: bool,
    /// Where it was asked for, which is where it's announced.
    pub channel_id: ChannelId,
    /// Whether the channels themselves aren't told.
    pub is_silent: bool,
    pub has_announcement: bool,
}

fn list(channels: &[ChannelId]) -> Option<String> {
    let listed = channels.iter().take(LISTED);
    let listed: Vec<_> = listed.map(|id| format!("<#{id}>")).collect();
    let more = channels.len() - listed.len();
    let listed = listed.join(", ");
    match more {
        _ if channels.is_empty() => None,
        0 => Some(listed),
        _ => Some(format!("{listed} and {more} more")),
    }
}

impl App {
    /// Starts or ends a lockdown.
    ///
    /// # Arguments
    ///
    /// * `replier` - Tells whoever asked how it goes. None when it ends on its own.
    pub async fn run_lockdown(
        self: &Arc<Self>,
        settings: &Arc<GuildSettings>,
        lockdown: Lockdown,
        request: LockRequest,
        replier: Option<Replier>,
    ) -> Result<Reply, Failure> {
        let guild_id = settings.id;
        let Lockdown {
            is_start,
            channel_id: starting_id,
            ..
        } = lockdown;
        let pick = |start: &'static str, end: &'static str| if is_start { start } else { end };
        let starting = self.discord.channel(guild_id, starting_id).await;
        let starting = starting.ok().flatten();
        let known = starting.as_ref().filter(|channel| !channel.is_hidden());
        let place = object!({
            "starting_channel_id": starting_id,
            "starting_channel_name": known.and_then(|channel| channel.name.as_deref()),
            "starting_channel_mention": format!("<#{starting_id}>"),
        });
        let executor = &request.executor;
        let mut variables = member_variables("executor", &self.cache, guild_id, executor);
        variables.extend(place.clone());
        variables.extend(object!({
            "lock_reason": request.reason,
            "lock_expires_timestamp": request.expires_at.map(seconds),
        }));
        let channels = &settings.data.lockdown.lockdown_channels;
        if channels.is_empty() {
            return settings.reply("lockdown.not_configured", variables);
        }
        if let Some(refusal) = self.refuse_lock_reason(settings, &request)? {
            return Ok(refusal);
        }
        let Some(working) = self.locks.lockdowns.start(guild_id) else {
            return settings.reply("lockdown.busy", variables);
        };

        if let Some(replier) = &replier {
            let key = pick("lockdown.starting", "lockdown.ending");
            let message = settings.render(key, variables.clone())?;
            replier.send(message).await?;
        }
        let (mut changed, mut skipped, mut failed) = (0, Vec::new(), Vec::new());
        let ids = channels
            .iter()
            .filter_map(|id| id.parse::<ChannelId>().ok());
        for id in ids {
            let Some(channel) = self.lockable_channel(guild_id, id).await else {
                failed.push((id, Problem::MissingAccess));
                continue;
            };
            let outcome = if is_start {
                self.lock_channel(settings, &channel, &request).await?
            } else {
                self.unlock_channel(settings, &channel, &request).await?
            };
            match outcome {
                Outcome::Changed => {
                    changed += 1;
                    if lockdown.is_silent || id == starting_id {
                        continue;
                    }
                    let key = pick("lockdown.start_notification", "lockdown.end_notification");
                    let mut variables = self.lock_variables(settings, id, &request);
                    variables.extend(place.clone());
                    let message = settings.render(key, variables)?;
                    self.notify_locked(guild_id, &channel, message).await;
                }
                Outcome::Unchanged => skipped.push(id),
                Outcome::MissingPermission("View Channel") => {
                    failed.push((id, Problem::MissingAccess));
                }
                _ => failed.push((id, Problem::MissingPermissions)),
            }
        }
        let mut connection = self.database.get().await?;
        // Nobody sees how it went when it ends on its own, so the error log says which channels
        // are still locked. Trying again could unlock one during a later lockdown.
        if !is_start && replier.is_none() {
            for (id, problem) in &failed {
                if queries::stored(&mut connection, *id).await?.is_empty() {
                    continue;
                }
                let operation = "Unlock a channel when a timed lockdown ended. Check Repaint's \
                                 access and permissions there, then unlock it.";
                self.errors.record(Report {
                    channel_id: Some(*id),
                    ..Report::new(guild_id, *problem, operation)
                });
            }
        }
        let expires_at = request.expires_at.filter(|_| is_start);
        match expires_at {
            Some(at) => {
                queries::set_lockdown_end(&mut connection, guild_id, starting_id, at).await?;
            }
            None => queries::forget_lockdown_end(&mut connection, guild_id).await?,
        }
        drop((connection, working));

        if changed > 0 {
            let action = if is_start {
                Action::LockdownStarted
            } else {
                Action::LockdownEnded
            };
            self.audit.record(Event {
                channel_id: Some(starting_id),
                reason: request.reason.clone(),
                count: Some(changed),
                until: expires_at,
                ..Event::new(guild_id, action, self.actor(executor.id()))
            });
        }
        let failed: Vec<_> = failed.into_iter().map(|(id, _)| id).collect();
        variables.extend(object!({
            "lockdown_total": channels.len(),
            "lockdown_changed": changed,
            "lockdown_skipped": list(&skipped),
            "lockdown_failed": list(&failed),
        }));
        let has_messages = starting.is_some_and(|channel| channel.has_messages());
        if changed > 0 && lockdown.has_announcement && has_messages {
            let key = pick("lockdown.start_announcement", "lockdown.end_announcement");
            if let Rendered::Ready { body, .. } = settings.render(key, variables.clone())? {
                let sent = self.discord.create_message(starting_id, &body, &[]);
                if let Err(error) = sent.await {
                    let place = Place {
                        channel_id: Some(starting_id),
                        ..Place::server(guild_id)
                    };
                    let operation = "Could not send the lockdown announcement.";
                    self.report(&error.into(), operation, place);
                }
            }
        }
        if let Some(replier) = replier {
            let key = pick("lockdown.started", "lockdown.ended");
            replier.send(settings.render(key, variables)?).await?;
            replier.finish(|| None).await;
        }
        Ok(Reply::none())
    }
}
