//! Punishments Repaint gives by itself, and the thresholds that lead to them.

use std::sync::Arc;

use futures_util::future::BoxFuture;
use jiff::Timestamp;
use repaint_config::thresholds::{CountedKind, CountedSource, Threshold, ThresholdAction};
use repaint_database::tables::{AuditActorType, InfractionAction, InfractionFlag};
use repaint_responses::{Object, Rendered};
use repaint_text::{format_duration, parse_duration};
use serde_json::{Value, json};

use super::{
    Infraction, Person, evidence_variables, infraction_variables, key, punish::until, queries,
    queries::NewInfraction,
};
use crate::{
    actions::RoleChange,
    app::App,
    audit_log::{Actor, Event},
    handling::{Failure, Place},
    settings::GuildSettings,
    variables::{iso, object},
};

/// A punishment nobody typed a command for.
pub struct Automatic<'a> {
    pub target: Person,
    pub action: InfractionAction,
    pub reason: &'a str,
    pub expires_at: Option<Timestamp>,
    /// Who or what decided it, for the audit log.
    pub actor: Actor,
    /// How much of their latest messages a ban deletes, in seconds.
    pub delete_message_seconds: i64,
    /// Whether they're told. None follows the server's settings.
    pub is_notified: Option<bool>,
    /// Whether what the server set to happen after punishments happens.
    pub runs_actions: bool,
    /// Whether automod started it, whose punishments don't run those unless a threshold asks.
    pub is_automod: bool,
    /// The threshold that gave it, and what it counted.
    pub threshold: Option<(&'a str, &'a Value)>,
}

struct Reached<'a> {
    threshold: &'a Threshold,
    counted: Vec<(i32, Timestamp)>,
}

impl App {
    /// Punishes someone without a moderator.
    ///
    /// # Returns
    ///
    /// None when they can't be punished in this server.
    ///
    /// # Errors
    ///
    /// Returns an error when they weren't punished. What goes wrong afterwards is only reported,
    /// since undoing the punishment needs its infraction.
    pub async fn punish_automatically(
        self: &Arc<Self>,
        settings: &Arc<GuildSettings>,
        data: Automatic<'_>,
    ) -> Result<Option<Infraction>, Failure> {
        let Automatic { target, action, .. } = &data;
        let (action, guild_id, target_id) = (*action, settings.id, target.id());
        let member = target.member();
        if member.is_none() && action != InfractionAction::Ban {
            let name = action.name().to_lowercase();
            return Err(Failure::Other(format!(
                "An automatic {name} needs the target in the server."
            )));
        }
        if member.is_some_and(|member| settings.is_immune(member, action)) {
            return Ok(None);
        }

        let myself = self.myself(guild_id).await?;
        let new = NewInfraction {
            guild_id,
            target_id,
            executor_id: myself.id(),
            action,
            reason: Some(data.reason),
            expires_at: data.expires_at,
            flag: Some(InfractionFlag::Automatic),
            created_at: None,
            threshold_key: data.threshold.map(|(id, _)| id),
            threshold_basis: data.threshold.map(|(_, basis)| basis.clone()),
            audit_log_id: None,
        };
        let stored = queries::store(&self.database, new).await?;
        let infraction = stored.ok_or_else(|| Failure::Other("nothing was saved".to_owned()))?;

        let executor = Person::Member(Arc::clone(&myself));
        let mut variables = self.describe("executor", guild_id, &executor);
        variables.extend(self.describe("target", guild_id, target));
        variables.extend(infraction_variables(&infraction));
        // Evidence comes later, through its command.
        variables.extend(evidence_variables("infraction_evidence", &[], 1));
        let told = format!("{}.user_notify", key(action));

        let removes = matches!(action, InfractionAction::Kick | InfractionAction::Ban);
        if member.is_some() && removes {
            // Anything still being sent to them goes first: once removed, they can't be messaged.
            self.following.messages.wait(&(guild_id, target_id)).await;
            let variables = variables.clone();
            self.notify_punished(settings, &infraction, &told, variables, data.is_notified)
                .await;
        }

        let reason = self.punishment_reason(settings, &myself, &infraction);
        let applied = self
            .apply(&infraction, data.delete_message_seconds, reason.as_deref())
            .await;
        if let Err(failure) = applied {
            self.delete_infractions(guild_id, &[infraction.id]).await?;
            return Err(failure);
        }

        self.audit
            .record(Event::punished(&infraction, data.actor.clone()));
        if let (InfractionAction::Ban, Some(at)) = (action, data.expires_at) {
            let scheduled = async {
                let mut connection = self.database.get().await?;
                queries::schedule_removal(&mut connection, &infraction, at).await?;
                Ok::<_, Failure>(())
            };
            if let Err(failure) = scheduled.await {
                let place = Place::member(guild_id, target_id);
                self.report(&failure, "Finish an automatic punishment.", place);
            }
        }

        // Telling and logging don't hold up whatever runs next.
        let (app, own, infraction_) = (Arc::clone(self), Arc::clone(settings), infraction.clone());
        let is_notified = data.is_notified;
        self.follow_up(guild_id, target_id, async move {
            if !removes {
                let variables = variables.clone();
                app.notify_punished(&own, &infraction_, &told, variables, is_notified)
                    .await;
            }
            app.log_punishment(&own, &infraction_, variables).await;
        });
        if data.runs_actions {
            self.run_actions(settings, &infraction, target, &executor);
        }
        if data.threshold.is_none() {
            self.run_thresholds(
                settings.clone(),
                target.clone(),
                infraction.clone(),
                data.is_automod,
            )
            .await;
        }
        Ok(Some(infraction))
    }

    /// Runs the strongest threshold an infraction reaches, if it reaches one.
    pub(super) fn run_thresholds(
        self: &Arc<Self>,
        settings: Arc<GuildSettings>,
        target: Person,
        infraction: Infraction,
        is_automod: bool,
    ) -> BoxFuture<'static, ()> {
        let app = Arc::clone(self);
        // A threshold can punish, which looks for thresholds, so this has to be boxed.
        Box::pin(async move {
            let place = Place::member(infraction.guild_id, infraction.target_id);
            let reached = match app.find_threshold(&settings, &infraction).await {
                Ok(Some(reached)) => reached,
                Ok(None) => return,
                Err(failure) => {
                    let operation = "Could not evaluate an infraction threshold.";
                    app.report(&failure, operation, place);
                    return;
                }
            };
            let recorded = async {
                let mut connection = app.database.get().await?;
                queries::record_run(&mut connection, &infraction, &reached.threshold.id).await?;
                Ok::<_, Failure>(())
            };
            if let Err(failure) = recorded.await {
                let operation = "Could not record an infraction threshold run.";
                app.report(&failure, operation, place);
                return;
            }
            app.act_on_threshold(&settings, target, &infraction, &reached, is_automod)
                .await;
        })
    }

    async fn find_threshold<'a>(
        &self,
        settings: &'a GuildSettings,
        infraction: &Infraction,
    ) -> Result<Option<Reached<'a>>, Failure> {
        let source = match infraction.flag {
            // Punishments given in Discord itself count toward none.
            Some(InfractionFlag::Native) => return Ok(None),
            Some(InfractionFlag::Automatic) => CountedSource::Automatic,
            Some(InfractionFlag::Quick) | None => CountedSource::Manual,
        };
        let counted = match infraction.action {
            InfractionAction::Warn => CountedKind::Warn,
            InfractionAction::Mute => CountedKind::Mute,
            InfractionAction::Kick => CountedKind::Kick,
            InfractionAction::Ban => CountedKind::Ban,
            InfractionAction::Unmute | InfractionAction::Unban => return Ok(None),
        };
        let thresholds: Vec<_> = settings
            .data
            .infractions
            .thresholds
            .iter()
            .filter(|threshold| threshold.action == counted && threshold.r#type == source)
            .collect();
        let Some(most) = thresholds.iter().map(|threshold| threshold.count).max() else {
            return Ok(None);
        };
        let windows: Option<Vec<i64>> = thresholds
            .iter()
            .map(|threshold| threshold.time_window)
            .collect();
        let longest = windows.and_then(|windows| windows.into_iter().max());

        let newest = infraction.created_at;
        let mut connection = self.database.get().await?;
        let since = longest.map(|window| before(newest, window));
        let history = queries::counted_with(&mut connection, infraction, since, most).await?;
        let is_reached = |threshold: &&Threshold| {
            let first = usize::try_from(threshold.count - 1).unwrap_or(usize::MAX);
            history.get(first).is_some_and(|(_, at)| {
                let age = newest.as_millisecond() - at.as_millisecond();
                threshold.time_window.is_none_or(|window| age <= window)
            })
        };
        // The one that needs the most wins, and of those the one with the shortest window.
        let strongest = thresholds
            .into_iter()
            .filter(is_reached)
            .min_by_key(|threshold| (-threshold.count, threshold.time_window.unwrap_or(i64::MAX)));
        let Some(threshold) = strongest else {
            return Ok(None);
        };

        if !threshold.repeat_punishment {
            let since = threshold.time_window.map(|window| before(newest, window));
            if queries::has_run(&mut connection, infraction, &threshold.id, since).await? {
                return Ok(None);
            }
        }
        let count = usize::try_from(threshold.count).unwrap_or(usize::MAX);
        Ok(Some(Reached {
            threshold,
            counted: history.into_iter().take(count).collect(),
        }))
    }

    async fn act_on_threshold(
        self: &Arc<Self>,
        settings: &Arc<GuildSettings>,
        target: Person,
        infraction: &Infraction,
        reached: &Reached<'_>,
        is_automod: bool,
    ) {
        let threshold = reached.threshold;
        let mut target = target;
        let mut variables = None;
        for (index, action) in threshold.actions.iter().enumerate() {
            let done = async {
                let member = target.member().cloned();
                let (change, roles) = match action {
                    ThresholdAction::CreateInfractions(_) => {
                        self.punish_for_threshold(
                            settings, &target, infraction, reached, action, is_automod,
                        )
                        .await;
                        return Ok(None);
                    }
                    ThresholdAction::AddRoles(change) => (RoleChange::Add, &change.roles),
                    ThresholdAction::RemoveRoles(change) => (RoleChange::Remove, &change.roles),
                    ThresholdAction::SetRoles(change) => (RoleChange::Set, &change.roles),
                    ThresholdAction::DirectMessage(_) if member.is_none() => return Ok(None),
                    ThresholdAction::CreateMessage(_) | ThresholdAction::DirectMessage(_) => {
                        if variables.is_none() {
                            variables = Some(
                                self.threshold_variables(settings, &target, infraction, threshold)
                                    .await?,
                            );
                        }
                        let variables = variables.clone().unwrap_or_default();
                        self.send_for_threshold(settings, &target, threshold, index, variables)
                            .await?;
                        return Ok(None);
                    }
                };
                let Some(member) = member else {
                    return Ok(None);
                };
                let reason = "Infraction threshold reached.";
                self.change_roles(settings.id, &member, change, roles, reason)
                    .await
                    .map(Some)
            };
            match done.await {
                // Each change of roles replaces the whole list, so later ones build on this.
                Ok(Some(changed)) => target = Person::Member(changed),
                Ok(None) => {}
                Err::<_, Failure>(failure) => {
                    let place = Place {
                        command: Some(name(action)),
                        ..Place::member(settings.id, target.id())
                    };
                    let operation = "Could not run an infraction threshold action.";
                    self.report(&failure, operation, place);
                }
            }
            if let ThresholdAction::CreateInfractions(punishments) = action
                && (punishments.kick.is_some() || punishments.ban.is_some())
            {
                // They're gone, so nothing later can be done to a member.
                target = Person::User(Arc::clone(target.user()));
            }
        }
    }

    async fn threshold_variables(
        &self,
        settings: &GuildSettings,
        target: &Person,
        infraction: &Infraction,
        threshold: &Threshold,
    ) -> Result<Object, Failure> {
        let myself = Person::Member(self.myself(settings.id).await?);
        let mut variables = self.describe("executor", settings.id, &myself);
        variables.extend(self.describe("target", settings.id, target));
        variables.extend(infraction_variables(infraction));
        let window = threshold.time_window;
        variables.extend(object!({
            "threshold_count": threshold.count,
            "threshold_window": window.map(|window| format_duration(window as f64)),
            "threshold_action": threshold.action,
            "threshold_type": threshold.r#type,
        }));
        Ok(variables)
    }

    async fn send_for_threshold(
        self: &Arc<Self>,
        settings: &GuildSettings,
        target: &Person,
        threshold: &Threshold,
        index: usize,
        variables: Object,
    ) -> Result<(), Failure> {
        let place = format!("threshold:{}:{index}", threshold.id);
        let body = match settings.render_infraction(&place, variables.clone())? {
            Some(Rendered::Ready { body, .. }) => body,
            Some(Rendered::Invalid(_)) => {
                let place = Place::member(settings.id, target.id());
                let operation = "Render an infraction threshold message.";
                self.report_message(settings.id, place, operation);
                return Ok(());
            }
            Some(Rendered::Skipped(_)) | None => return Ok(()),
        };
        if let ThresholdAction::CreateMessage(message) = &threshold.actions[index] {
            self.post_action_message(settings.id, &message.delivery, body, &variables)
                .await?;
        } else {
            // Many members don't take direct messages.
            let _ = self.discord.message_user(target.id(), &body).await;
        }
        Ok(())
    }

    async fn punish_for_threshold(
        self: &Arc<Self>,
        settings: &Arc<GuildSettings>,
        target: &Person,
        infraction: &Infraction,
        reached: &Reached<'_>,
        action: &ThresholdAction,
        is_automod: bool,
    ) {
        let ThresholdAction::CreateInfractions(chosen) = action else {
            return;
        };
        let basis = describe_basis(infraction.action, reached);
        let id = reached.threshold.id.as_str();
        let automatic = |action, reason, duration: Option<&str>, notify, runs_actions| Automatic {
            target: target.clone(),
            action,
            reason,
            expires_at: duration.and_then(parse_duration).and_then(until),
            actor: Actor::of(AuditActorType::Threshold),
            delete_message_seconds: 0,
            is_notified: notify,
            runs_actions,
            is_automod,
            threshold: Some((id, &basis)),
        };

        let warn = chosen.warn.as_ref().map(|warn| {
            let own = &warn.warning;
            let duration = own.duration.as_deref();
            let kind = InfractionAction::Warn;
            automatic(
                kind,
                &own.reason,
                duration,
                own.notify_target,
                warn.run_actions,
            )
        });
        let mute = chosen.mute.as_ref().map(|mute| {
            let own = &mute.mute;
            let duration = Some(own.duration.as_str());
            let kind = InfractionAction::Mute;
            automatic(
                kind,
                &own.reason,
                duration,
                own.notify_target,
                mute.run_actions,
            )
        });
        let kick = chosen.kick.as_ref().map(|kick| {
            let own = &kick.kick;
            let kind = InfractionAction::Kick;
            automatic(kind, &own.reason, None, own.notify_target, kick.run_actions)
        });
        let ban = chosen.ban.as_ref().map(|ban| {
            let own = &ban.ban;
            let duration = own.duration.as_deref();
            let kind = InfractionAction::Ban;
            Automatic {
                delete_message_seconds: own.delete_message_seconds,
                ..automatic(
                    kind,
                    &own.reason,
                    duration,
                    own.notify_target,
                    ban.run_actions,
                )
            }
        });

        for punishment in [warn, mute, kick, ban].into_iter().flatten() {
            let action = punishment.action;
            if target.member().is_none() && action != InfractionAction::Ban {
                continue;
            }
            if let Err(failure) = self.punish_automatically(settings, punishment).await {
                let place = Place {
                    command: Some(action.name()),
                    ..Place::member(settings.id, target.id())
                };
                let operation = "Could not issue an infraction threshold punishment.";
                self.report(&failure, operation, place);
            }
        }
    }
}

/// Describes what a threshold counted, so it can be checked again once some of it is deleted.
fn describe_basis(action: InfractionAction, reached: &Reached<'_>) -> Value {
    let Reached { threshold, counted } = reached;
    let first = counted.iter().map(|(_, at)| *at).min();
    json!({
        "action": action.name(),
        "type": threshold.r#type,
        "count": threshold.count,
        "window_ms": threshold.time_window,
        "since": iso(first.unwrap_or_default()),
        "counted": counted.iter().map(|(id, _)| id).collect::<Vec<_>>(),
    })
}

/// Whether what's left of a threshold's infractions would still reach it.
pub fn is_still_reached(count: usize, window: Option<i64>, mut left: Vec<Timestamp>) -> bool {
    if left.len() < count {
        return false;
    }
    let Some(window) = window else { return true };
    left.sort_unstable();
    left.windows(count.max(1)).any(|near| {
        let (first, last) = (near[0], near[near.len() - 1]);
        last.as_millisecond() - first.as_millisecond() <= window
    })
}

fn before(time: Timestamp, milliseconds: i64) -> Timestamp {
    let time = time.as_millisecond().saturating_sub(milliseconds);
    Timestamp::from_millisecond(time).unwrap_or(Timestamp::MIN)
}

fn name(action: &ThresholdAction) -> &'static str {
    match action {
        ThresholdAction::CreateInfractions(_) => "CreateInfractions",
        ThresholdAction::AddRoles(_) => "AddRoles",
        ThresholdAction::RemoveRoles(_) => "RemoveRoles",
        ThresholdAction::SetRoles(_) => "SetRoles",
        ThresholdAction::CreateMessage(_) => "CreateMessage",
        ThresholdAction::DirectMessage(_) => "DirectMessage",
    }
}
