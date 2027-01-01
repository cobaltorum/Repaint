//! What cases do: their actions run one after another, and then their alerts catch up.

use std::{
    collections::{BTreeSet, HashMap},
    sync::Arc,
    time::Duration,
};

use diesel::{
    BoolExpressionMethods, ExpressionMethods, JoinOnDsl, NullableExpressionMethods,
    OptionalExtension, QueryDsl, QueryResult, SelectableHelper,
};
use diesel_async::{AsyncConnection, AsyncPgConnection, RunQueryDsl};
use futures_util::future::BoxFuture;
use jiff::{SignedDuration, Timestamp};
use repaint_database::tables::{
    AuditActorType, DetectionActionStatus, DetectionActionType, DetectionActorType,
    DetectionCaseEventType, DetectionCaseStatus, DetectionSubjectType, DetectionUndoStatus,
    InfractionAction, InfractionFlag, detection_action, detection_alert, detection_case_signal,
    detection_signal, infraction, infraction_removal_job,
};
use repaint_text::{is_permanent, length, parse_duration};
use serde::Deserialize;
use serde_json::{Value, json};
use tokio::sync::watch;

use super::{Actor, Case, store::Action, upkeep::distinct};
use crate::{
    app::App,
    lib::{
        audit_log::{self, Event, Reference},
        discord::DiscordError,
        error_log::{Problem, Report},
        handling::{Failure, Place},
        infractions::{Automatic, Infraction, Person, Undone, parse_action, until},
        settings::GuildSettings,
        utils::{ChannelId, GuildId, MessageId, UserId, cut, lock},
    },
};

/// Why an action that was cut off failed.
const INTERRUPTED: &str = "interrupted";

/// Why an action wasn't needed: someone deleted the messages first.
pub const MESSAGES_DELETED: &str = "messages_deleted";

pub const MISSING_PERMISSIONS: &str = "missing_permissions";

/// How many actions are taken at once.
const CLAIM_SIZE: i64 = 20;

/// How often a run takes more. The rest waits for the next one.
const MAX_CLAIMS: usize = 25;

/// The most messages one query looks up.
const MESSAGE_BATCH: usize = 100;

/// The longest reason a punishment gets.
const MAX_REASON_LENGTH: usize = 512;

/// How an action went. Codes say why it didn't work.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Outcome {
    /// With the infraction it gave, if it's a punishment.
    Done(Option<i32>),
    /// There was nothing to do, or it must not be done.
    Skipped(&'static str),
    Failed(&'static str),
}

enum Undoing {
    Undone,
    Skipped,
    Failed(&'static str),
}

/// What kinds of action ran, by their case.
type Ran = HashMap<i32, Vec<DetectionActionType>>;

/// Cases that changed.
#[derive(Clone, Debug, Default)]
pub struct Changes {
    pub changed: BTreeSet<i32>,
    /// Those that reached a new highest band.
    pub banded: BTreeSet<i32>,
    /// Those that a flow escalated.
    pub escalated: BTreeSet<i32>,
}

/// Changes that the next run takes care of.
pub struct Queued {
    changes: Changes,
    done: watch::Receiver<()>,
}

/// What a punishment's threshold counted, as it's saved.
#[derive(Deserialize)]
struct Basis {
    action: String,
    r#type: String,
    count: usize,
    window_ms: Option<i64>,
    since: Timestamp,
    counted: Vec<i32>,
}

impl Basis {
    /// Whether infractions from these times are still enough.
    fn is_reached(&self, mut times: Vec<Timestamp>) -> bool {
        if self.count == 0 || times.len() < self.count {
            return false;
        }
        let Some(window) = self.window_ms else {
            return true;
        };

        times.sort();

        times.windows(self.count).any(|times| {
            let first = times[0];
            let last = times[self.count - 1];
            last.as_millisecond() - first.as_millisecond() <= window
        })
    }
}

fn severity(action: InfractionAction) -> u8 {
    match action {
        InfractionAction::Warn => 1,
        InfractionAction::Mute => 2,
        InfractionAction::Kick => 3,
        InfractionAction::Ban => 4,
        InfractionAction::Unmute | InfractionAction::Unban => 0,
    }
}

/// Whether the punishment an action gave can be taken back.
pub fn can_undo(params: &Value) -> bool {
    let name = params["action"].as_str();
    name.is_some_and(|name| ["Warn", "Mute", "Ban"].contains(&name))
}

/// Whether what an action did can be taken back.
pub fn is_reversible(action: &Action) -> bool {
    action.type_ == DetectionActionType::Infraction && can_undo(&action.params)
}

/// Names who decided on an action, for the audit log.
fn decided_by(action: &Action, case: &Case) -> audit_log::Actor {
    match (action.decided_by_type, &action.decided_by_id) {
        (DetectionActorType::Moderator, Some(id)) => audit_log::Actor {
            id: Some(id.clone()),
            ..audit_log::Actor::of(AuditActorType::Moderator)
        },
        _ => audit_log::Actor {
            id: Some(case.flow_id.clone()),
            name: Some(case.flow_name.clone()),
            ..audit_log::Actor::of(AuditActorType::Flow)
        },
    }
}

pub fn is_forbidden(error: &DiscordError) -> bool {
    error.status() == Some(403)
}

// Taking actions off the queue, and noting how they went.

/// Takes actions that wait, or undoing them, so nobody else runs them too.
async fn claim(
    connection: &mut AsyncPgConnection,
    guild_id: GuildId,
    is_undo: bool,
) -> QueryResult<Vec<Action>> {
    use detection_action as action;

    let guild_id = &guild_id.to_string();
    connection
        .transaction(async |connection| {
            let waiting = action::table
                .filter(action::guild_id.eq(guild_id))
                .order((action::created_at, action::position, action::id))
                .limit(CLAIM_SIZE)
                .select(action::id)
                .for_update()
                .skip_locked();

            let ids: Vec<i32> = if is_undo {
                let waiting = waiting.filter(action::undo_status.eq(DetectionUndoStatus::Pending));
                waiting.load(connection).await?
            } else {
                let waiting = waiting.filter(action::status.eq(DetectionActionStatus::Pending));
                waiting.load(connection).await?
            };

            let claimed = diesel::update(action::table)
                .filter(action::guild_id.eq(guild_id))
                .filter(action::id.eq_any(ids));
            let now = Timestamp::now();
            let mut actions: Vec<Action> = if is_undo {
                claimed
                    .set((
                        action::undo_status.eq(DetectionUndoStatus::Running),
                        action::undo_started_at.eq(now),
                    ))
                    .returning(Action::as_returning())
                    .get_results(connection)
                    .await?
            } else {
                claimed
                    .set((
                        action::status.eq(DetectionActionStatus::Running),
                        action::started_at.eq(now),
                    ))
                    .returning(Action::as_returning())
                    .get_results(connection)
                    .await?
            };

            actions.sort_by_key(|action| (action.created_at, action.position, action.id));

            Ok(actions)
        })
        .await
}

async fn find_action(
    connection: &mut AsyncPgConnection,
    guild_id: &str,
    id: i32,
) -> QueryResult<Option<Action>> {
    let found = detection_action::table
        .find((guild_id, id))
        .select(Action::as_select())
        .first(connection);
    found.await.optional()
}

impl App {
    /// Notes how an action went. One thought to be cut off may still turn out to have finished.
    async fn complete_action(
        &self,
        settings: &Arc<GuildSettings>,
        id: i32,
        outcome: Outcome,
    ) -> Result<(), Failure> {
        use detection_action as action;

        change_cases!(self, settings, |work| {
            let guild_id = &work.context.guild_id;
            let Some(found) = find_action(work.connection, guild_id, id).await? else {
                return Ok(());
            };
            let is_awaited = found.status == DetectionActionStatus::Running
                || found.status == DetectionActionStatus::Failed
                    && found.error_code.as_deref() == Some(INTERRUPTED);
            let Some(case) = work.case(found.case_id).await?.filter(|_| is_awaited) else {
                return Ok(());
            };
            let (status, infraction_id, code) = match outcome {
                Outcome::Done(infraction) => (DetectionActionStatus::Succeeded, infraction, None),
                Outcome::Skipped(code) => (DetectionActionStatus::Cancelled, None, Some(code)),
                Outcome::Failed(code) => (DetectionActionStatus::Failed, None, Some(code)),
            };
            let changed = diesel::update(action::table.find((guild_id, id)));
            changed
                .set((
                    action::status.eq(status),
                    action::infraction_id.eq(infraction_id),
                    action::error_code.eq(code),
                    action::completed_at.eq(work.context.now),
                ))
                .execute(work.connection)
                .await?;
            let is_done = matches!(outcome, Outcome::Done(_));
            // It was called a false positive while this ran.
            if is_done && case.status == DetectionCaseStatus::Dismissed && is_reversible(&found) {
                diesel::update(action::table.find((guild_id, id)))
                    .set((
                        action::undo_status.eq(DetectionUndoStatus::Pending),
                        action::undo_requested_by.eq(&case.closed_by_id),
                    ))
                    .execute(work.connection)
                    .await?;
            }
            let actor = Actor {
                kind: found.decided_by_type,
                id: found.decided_by_id.clone(),
            };
            let data = json!({
                "action_id": id,
                "type": found.type_.name(),
                "status": status.name(),
                "infraction_id": infraction_id,
                "error_code": code,
            });
            let kind = DetectionCaseEventType::ActionCompleted;
            work.write_event(&case, kind, &actor, data).await
        })
    }

    async fn complete_undo(
        &self,
        settings: &Arc<GuildSettings>,
        id: i32,
        outcome: Undoing,
    ) -> Result<(), Failure> {
        use detection_action as action;

        change_cases!(self, settings, |work| {
            let guild_id = &work.context.guild_id;
            let Some(found) = find_action(work.connection, guild_id, id).await? else {
                return Ok(());
            };
            let is_awaited = found.undo_status == Some(DetectionUndoStatus::Running)
                || found.undo_status == Some(DetectionUndoStatus::Failed)
                    && found.error_code.as_deref() == Some(INTERRUPTED);
            let Some(case) = work.case(found.case_id).await?.filter(|_| is_awaited) else {
                return Ok(());
            };
            let now = work.context.now;
            let (status, code, undone_at) = match outcome {
                Undoing::Undone => (DetectionUndoStatus::Succeeded, None, Some(now)),
                Undoing::Skipped => (DetectionUndoStatus::Skipped, None, None),
                Undoing::Failed(code) => (DetectionUndoStatus::Failed, Some(code), None),
            };
            diesel::update(action::table.find((guild_id, id)))
                .set((
                    action::undo_status.eq(status),
                    action::error_code.eq(code),
                    action::undone_at.eq(undone_at),
                ))
                .execute(work.connection)
                .await?;
            let moderator = found.undo_requested_by.as_ref().map(Actor::moderator);
            let data = json!({
                "action_id": id,
                "type": found.type_.name(),
                "status": status.name(),
                "error_code": code,
            });
            let kind = DetectionCaseEventType::ActionUndone;
            let actor = moderator.unwrap_or(Actor::SYSTEM);
            work.write_event(&case, kind, &actor, data).await
        })
    }

    /// Gives up on actions that have run for so long that they must have been cut off.
    pub async fn fail_interrupted_actions(
        &self,
        settings: &Arc<GuildSettings>,
        started_before: Timestamp,
    ) -> Result<(), Failure> {
        use detection_action as action;

        change_cases!(self, settings, |work| {
            let (guild_id, now) = (&work.context.guild_id, work.context.now);
            let actions: Vec<Action> = diesel::update(action::table)
                .filter(action::guild_id.eq(guild_id))
                .filter(action::status.eq(DetectionActionStatus::Running))
                .filter(action::started_at.lt(started_before))
                .set((
                    action::status.eq(DetectionActionStatus::Failed),
                    action::error_code.eq(INTERRUPTED),
                    action::completed_at.eq(now),
                ))
                .returning(Action::as_returning())
                .get_results(work.connection)
                .await?;
            let undos: Vec<Action> = diesel::update(action::table)
                .filter(action::guild_id.eq(guild_id))
                .filter(action::undo_status.eq(DetectionUndoStatus::Running))
                .filter(action::undo_started_at.lt(started_before))
                .set((
                    action::undo_status.eq(DetectionUndoStatus::Failed),
                    action::error_code.eq(INTERRUPTED),
                ))
                .returning(Action::as_returning())
                .get_results(work.connection)
                .await?;
            let completed = DetectionCaseEventType::ActionCompleted;
            let actions = actions.iter().map(|action| (action, completed));
            let undone = DetectionCaseEventType::ActionUndone;
            let undos = undos.iter().map(|action| (action, undone));
            for (found, kind) in actions.chain(undos) {
                let Some(case) = work.case(found.case_id).await? else {
                    continue;
                };
                let data = json!({
                    "action_id": found.id,
                    "type": found.type_.name(),
                    "status": "Failed",
                    "error_code": INTERRUPTED,
                });
                work.write_event(&case, kind, &Actor::SYSTEM, data).await?;
            }
            Ok(())
        })
    }

    /// Cancels what flows still wanted to do, and returns the cases it was for.
    async fn cancel_flow_actions(
        &self,
        settings: &Arc<GuildSettings>,
    ) -> Result<Vec<i32>, Failure> {
        use detection_action as action;

        change_cases!(self, settings, |work| {
            diesel::update(action::table)
                .filter(action::guild_id.eq(&work.context.guild_id))
                .filter(action::status.eq(DetectionActionStatus::Pending))
                .filter(action::decided_by_type.eq(DetectionActorType::Flow))
                .set((
                    action::status.eq(DetectionActionStatus::Cancelled),
                    action::error_code.eq("module_off"),
                    action::completed_at.eq(work.context.now),
                ))
                .returning(action::case_id)
                .get_results(work.connection)
                .await
        })
    }

    /// Runs what waits, and then undoes what has to be.
    async fn run_case_actions(
        self: &Arc<Self>,
        settings: &Arc<GuildSettings>,
    ) -> Result<Ran, Failure> {
        let mut ran = Ran::new();

        for is_undo in [false, true] {
            for _ in 0..MAX_CLAIMS {
                let mut connection = self.database.get().await?;
                let actions = claim(&mut connection, settings.id, is_undo).await?;
                drop(connection);

                if actions.is_empty() {
                    break;
                }

                for action in &actions {
                    ran.entry(action.case_id).or_default().push(action.type_);
                }

                for action in &actions {
                    let place = Place::server(settings.id);
                    if is_undo {
                        let undone = self
                            .undo_case_action(settings, action)
                            .await
                            .unwrap_or_else(|failure| {
                                self.report(&failure, CASE_WORK, place);
                                Undoing::Failed("executor_error")
                            });
                        self.complete_undo(settings, action.id, undone).await?;
                    } else {
                        let outcome = self.run_case_action(settings, action).await.unwrap_or_else(
                            |failure| {
                                self.report(&failure, CASE_WORK, place);
                                Outcome::Failed("executor_error")
                            },
                        );
                        self.complete_action(settings, action.id, outcome).await?;
                    }
                }
            }
        }

        Ok(ran)
    }
}

// Doing what an action says.

/// What Repaint was doing when a case's work fails.
pub const CASE_WORK: &str = "Could not finish AI Auto Moderation's work for a case.";

impl App {
    async fn run_case_action(
        self: &Arc<Self>,
        settings: &Arc<GuildSettings>,
        action: &Action,
    ) -> Result<Outcome, Failure> {
        let found = self.find_case(settings.id, action.case_id).await?;
        let case = found.ok_or_else(|| Failure::Other("its case is gone".to_owned()))?;
        match action.type_ {
            DetectionActionType::DeleteContent => {
                self.delete_case_content(settings, action, &case).await
            }
            DetectionActionType::Infraction => {
                let Some(id) = case.member_id.as_ref().and_then(|id| id.parse().ok()) else {
                    return Ok(Outcome::Skipped("no_member"));
                };
                let mut turn = self.detecting.punishing.join((settings.id, id));
                turn.come().await;
                self.punish_for_case(settings, action, &case, id).await
            }
            DetectionActionType::Notify => self.publish_alert(settings, case.id).await,
            DetectionActionType::Log => self.log_case(settings, &case).await,
            DetectionActionType::AskJev => self.ask_jev_about(settings, action, &case).await,
            // These only decide where a case goes, and are never stored to run.
            DetectionActionType::Escalate | DetectionActionType::Route => {
                let kind = action.type_.name();
                Err(Failure::Other(format!("{kind} isn't something to run")))
            }
        }
    }

    pub async fn find_case(&self, guild_id: GuildId, id: i32) -> Result<Option<Case>, Failure> {
        use repaint_database::tables::detection_case;

        let mut connection = self.database.get().await?;
        let found = detection_case::table
            .find((guild_id.to_string(), id))
            .select(Case::as_select())
            .first(&mut connection);
        Ok(found.await.optional()?)
    }

    /// Notes in a server's error log that Discord refused something for lack of permissions.
    fn report_refusal(&self, error: &DiscordError, operation: &str, place: Place<'_>) {
        let Some(guild_id) = place.guild_id.filter(|_| is_forbidden(error)) else {
            return;
        };
        self.errors.record(Report {
            channel_id: place.channel_id,
            target_id: place.target_id,
            ..Report::new(guild_id, Problem::MissingPermissions, operation)
        });
    }

    /// Deletes a flagged message, and leaves its log to Repaint's own audit log.
    ///
    /// # Returns
    ///
    /// Whether there was a message to delete.
    pub async fn delete_flagged(
        &self,
        guild_id: GuildId,
        channel_id: ChannelId,
        id: MessageId,
    ) -> Result<bool, DiscordError> {
        let reservation = self.deletions.reserve([id]);
        let deleted = async {
            // This also keeps a wrong channel from leading into another server.
            if self.discord.channel(guild_id, channel_id).await?.is_none() {
                return Ok::<_, DiscordError>(false);
            }
            let reason = Some("AI Auto Moderation");
            self.discord.delete_message(channel_id, id, reason).await?;
            Ok(true)
        };

        match deleted.await {
            Ok(true) => {}
            Ok(false) => return Ok(false),
            // Whoever else deleted it, that's logged as usual.
            Err(error) if error.is_not_found() => return Ok(false),
            Err(error) => {
                let place = Place {
                    channel_id: Some(channel_id),
                    ..Place::server(guild_id)
                };
                let operation = "Delete a message AI Auto Moderation flagged.";
                self.report_refusal(&error, operation, place);
                return Err(error);
            }
        }

        reservation.finish();

        if let Err(error) = self.messages.mark_deleted(guild_id, &[id]).await {
            self.report(&error.into(), CASE_WORK, Place::server(guild_id));
        }

        Ok(true)
    }

    /// Gets the signals an action is about.
    async fn action_signals(
        &self,
        guild_id: GuildId,
        action: &Action,
    ) -> Result<Vec<(String, DetectionSubjectType, String, Option<String>)>, Failure> {
        use detection_signal as signal;

        let ids = action.signal_ids.as_deref().unwrap_or_default();
        if ids.is_empty() {
            return Ok(Vec::new());
        }

        let mut connection = self.database.get().await?;
        let signals = signal::table
            .filter(signal::guild_id.eq(guild_id.to_string()))
            .filter(signal::id.eq_any(ids))
            .order(signal::id)
            .select((
                signal::kind,
                signal::subject_type,
                signal::subject_id,
                signal::channel_id,
            ))
            .load(&mut connection);

        Ok(signals.await?)
    }

    async fn delete_case_content(
        &self,
        settings: &GuildSettings,
        action: &Action,
        case: &Case,
    ) -> Result<Outcome, Failure> {
        let signals = self.action_signals(settings.id, action).await?;
        let messages = flagged_messages(signals.iter().filter_map(|(_, kind, id, channel_id)| {
            let is_message = *kind == DetectionSubjectType::Message;
            is_message.then_some((id.as_str(), channel_id.as_deref()))
        }));
        if messages.is_empty() {
            return Ok(Outcome::Skipped("nothing_to_delete"));
        }

        let mut deleted = 0;
        let mut channels = BTreeSet::new();
        let mut is_refused = false;
        for (id, channel_id) in messages {
            match self.delete_flagged(settings.id, channel_id, id).await {
                Ok(true) => {
                    deleted += 1;
                    channels.insert(channel_id);
                }
                Ok(false) => {}
                Err(error) if is_forbidden(&error) => is_refused = true,
                Err(error) => return Err(error.into()),
            }
        }

        if deleted > 0 {
            let only = channels.first().filter(|_| channels.len() == 1);
            let actor = decided_by(action, case);
            self.audit.record(Event {
                target_id: case.member_id.as_ref().and_then(|id| id.parse().ok()),
                channel_id: only.copied(),
                reference: Some(Reference::Case(case.id)),
                count: Some(deleted),
                ..Event::new(settings.id, audit_log::Action::MessageDeleted, actor)
            });
        }

        Ok(if is_refused {
            Outcome::Failed(MISSING_PERMISSIONS)
        } else {
            Outcome::Done(None)
        })
    }

    async fn punish_for_case(
        self: &Arc<Self>,
        settings: &Arc<GuildSettings>,
        action: &Action,
        case: &Case,
        member_id: UserId,
    ) -> Result<Outcome, Failure> {
        let text = |name: &str| match &action.params[name] {
            Value::Null => Ok(None),
            Value::String(text) => Ok(Some(text.as_str())),
            _ => Err(()),
        };
        let (Ok(Some(name)), Ok(duration), Ok(reason)) =
            (text("action"), text("duration"), text("reason"))
        else {
            return Ok(Outcome::Failed("invalid_punishment"));
        };

        let punishment = parse_action(name).filter(|action| severity(*action) > 0);
        let Some(punishment) = punishment else {
            return Ok(Outcome::Failed("invalid_punishment"));
        };

        let cooldown = settings.data.detection.punishment_cooldown_ms;

        if cooldown > 0 {
            let since = Timestamp::now() - SignedDuration::from_millis(cooldown);

            let mut connection = self.database.get().await?;
            let recent: Vec<InfractionAction> = infraction::table
                .filter(infraction::guild_id.eq(settings.id.to_string()))
                .filter(infraction::target_id.eq(member_id.to_string()))
                .filter(infraction::flag.eq(InfractionFlag::Automatic))
                .filter(infraction::created_at.gt(since))
                .select(infraction::action)
                .load(&mut connection)
                .await?;

            let needed = severity(punishment);

            if recent.iter().any(|action| severity(*action) >= needed) {
                return Ok(Outcome::Skipped("recently_punished"));
            }
        }

        let reason = match reason {
            Some(reason) => reason.to_owned(),
            None => self.case_reason(settings, action, case).await?,
        };
        let place = Place::member(settings.id, member_id);
        let actor = decided_by(action, case);
        let punished =
            self.give_case_punishment(settings, (punishment, duration, &reason), member_id, actor);

        match punished.await {
            Err(Failure::Discord(error)) if is_forbidden(&error) => {
                let name = punishment.name();
                let operation = format!("{name} a member for AI Auto Moderation.");
                self.report_refusal(&error, &operation, place);
                Ok(Outcome::Failed(MISSING_PERMISSIONS))
            }
            result => result,
        }
    }

    async fn give_case_punishment(
        self: &Arc<Self>,
        settings: &Arc<GuildSettings>,
        (action, duration, reason): (InfractionAction, Option<&str>, &str),
        member_id: UserId,
        actor: audit_log::Actor,
    ) -> Result<Outcome, Failure> {
        let target = match self.discord.member(settings.id, member_id).await? {
            Some(member) => Person::Member(member),
            None if action != InfractionAction::Ban => {
                return Ok(Outcome::Skipped("member_left"));
            }
            None if self.discord.ban(settings.id, member_id).await?.is_some() => {
                return Ok(Outcome::Skipped("already_banned"));
            }
            None => Person::User(self.known_user(member_id).await?),
        };

        let duration =
            duration.filter(|duration| action != InfractionAction::Kick && !is_permanent(duration));
        let expires_at = match duration {
            Some(duration) => {
                let ends = parse_duration(duration).and_then(until);
                let unreadable = || Failure::Other("its duration can't be read".to_owned());
                Some(ends.ok_or_else(unreadable)?)
            }
            None if action == InfractionAction::Mute => {
                return Err(Failure::Other("a mute needs a duration".to_owned()));
            }
            None => None,
        };

        let given = self.punish_automatically(
            settings,
            Automatic {
                target,
                action,
                reason,
                expires_at,
                actor,
                delete_message_seconds: 0,
                is_notified: None,
                runs_actions: true,
                is_automod: false,
                threshold: None,
            },
        );

        Ok(match given.await? {
            Some(infraction) => Outcome::Done(Some(infraction.id)),
            None => Outcome::Skipped("immune"),
        })
    }

    /// Writes why a case punishes someone: what was found, or else the flow's name.
    async fn case_reason(
        &self,
        settings: &GuildSettings,
        action: &Action,
        case: &Case,
    ) -> Result<String, Failure> {
        let mut labels = Vec::new();
        for (kind, ..) in self.action_signals(settings.id, action).await? {
            let label = self.kind_label(settings, &kind);
            if !labels.contains(&label) {
                labels.push(label);
            }
        }

        let why = if labels.is_empty() {
            case.flow_name.clone()
        } else {
            labels.join(", ")
        };
        let reason = format!("AI Auto Moderation: {why}.");

        Ok(if length(&reason) > MAX_REASON_LENGTH {
            format!("{}…", cut(&reason, MAX_REASON_LENGTH - 1))
        } else {
            reason
        })
    }

    async fn undo_case_action(
        self: &Arc<Self>,
        settings: &Arc<GuildSettings>,
        action: &Action,
    ) -> Result<Undoing, Failure> {
        let is_punishment = action.type_ == DetectionActionType::Infraction;
        let Some(id) = action.infraction_id.filter(|_| is_punishment) else {
            return Ok(Undoing::Skipped);
        };

        // A moderator may have removed it already.
        let Some(given) = self.infraction(settings.id, id).await? else {
            return Ok(Undoing::Skipped);
        };

        let undone = async {
            let reason = "AI Auto Moderation: marked as a false positive.";
            let is_lifted = self.lift_for_case(settings, &given, reason).await?;
            // It goes whether or not there was something left to lift, so it stops counting.
            self.remove_infraction(&given).await?;
            self.undo_thresholds(settings, &given).await?;
            Ok::<_, Failure>(is_lifted)
        };

        let is_lifted = match undone.await {
            Ok(is_lifted) => is_lifted,
            Err(Failure::Discord(error)) if is_forbidden(&error) => {
                return Ok(Undoing::Failed(MISSING_PERMISSIONS));
            }
            Err(failure) => return Err(failure),
        };

        let actor = match &action.undo_requested_by {
            Some(id) => audit_log::Actor {
                id: Some(id.clone()),
                ..audit_log::Actor::of(AuditActorType::Moderator)
            },
            None => audit_log::Actor::repaint(),
        };

        let note = if is_lifted {
            "The punishment was lifted"
        } else {
            "Its record was removed"
        };
        self.audit.record(Event {
            action: audit_log::Action::PunishmentUndone,
            until: None,
            note: Some(note.to_owned()),
            ..Event::punished(&given, actor)
        });

        Ok(if is_lifted {
            Undoing::Undone
        } else {
            Undoing::Skipped
        })
    }

    /// Ends a punishment, if it still goes on. Returns whether it did.
    async fn lift_for_case(
        &self,
        settings: &GuildSettings,
        given: &Infraction,
        reason: &str,
    ) -> Result<bool, Failure> {
        let myself = self.myself(settings.id).await?;
        let undone = self
            .undo_punishment(settings, given, &myself, Some(reason))
            .await;
        if let Err(Failure::Discord(error)) = &undone {
            let operation = "Undo AI Auto Moderation's punishment after a false positive.";
            let place = Place::member(settings.id, given.target_id);
            self.report_refusal(error, operation, place);
        }

        Ok(undone? == Undone::Lifted)
    }

    async fn remove_infraction(&self, given: &Infraction) -> Result<(), Failure> {
        use infraction_removal_job as job;

        let guild_id = given.guild_id.to_string();

        let mut connection = self.database.get().await?;
        connection
            .transaction(async |connection| {
                diesel::delete(job::table)
                    .filter(job::guild_id.eq(&guild_id))
                    .filter(job::infraction_id.eq(given.id))
                    .execute(connection)
                    .await?;
                diesel::delete(infraction::table.find((given.id, &guild_id)))
                    .execute(connection)
                    .await
            })
            .await?;

        Ok(())
    }

    /// Lifts the punishments that were only given because a removed infraction counted.
    async fn undo_thresholds(
        &self,
        settings: &GuildSettings,
        removed: &Infraction,
    ) -> Result<(), Failure> {
        let guild_id = removed.guild_id.to_string();
        let target_id = removed.target_id.to_string();

        let mut connection = self.database.get().await?;
        let punishments: Vec<Infraction> = infraction::table
            .filter(infraction::guild_id.eq(&guild_id))
            .filter(infraction::target_id.eq(&target_id))
            .filter(infraction::threshold_basis.is_not_null())
            .load(&mut connection)
            .await?;
        drop(connection);

        for given in punishments {
            let basis = given.threshold_basis.clone().unwrap_or_default();
            let Ok(basis) = serde_json::from_value::<Basis>(basis) else {
                continue;
            };
            let Some(counted) = parse_action(&basis.action) else {
                continue;
            };

            let can_be_lifted = matches!(
                given.action,
                InfractionAction::Warn | InfractionAction::Mute | InfractionAction::Ban
            );
            if !basis.counted.contains(&removed.id) || !can_be_lifted {
                continue;
            }

            let mut connection = self.database.get().await?;
            let mut left = infraction::table
                .filter(infraction::guild_id.eq(&guild_id))
                .filter(infraction::target_id.eq(&target_id))
                .filter(infraction::action.eq(counted))
                .filter(infraction::id.ne(given.id))
                .filter(infraction::created_at.ge(basis.since))
                .select(infraction::created_at)
                .into_boxed();

            left = if basis.r#type == "Automatic" {
                left.filter(infraction::flag.eq(InfractionFlag::Automatic))
            } else {
                // Moderators' quick actions count as manual.
                let quick = infraction::flag.eq(InfractionFlag::Quick);
                left.filter(infraction::flag.is_null().or(quick))
            };
            if basis.is_reached(left.load(&mut connection).await?) {
                continue;
            }
            drop(connection);

            let reason = "AI Auto Moderation: what this punishment counted was a false positive.";
            let is_lifted = self.lift_for_case(settings, &given, reason).await?;

            // One that a moderator has replaced since is theirs now, record and all. One that just
            // ended is removed, so its threshold can be reached again.
            if !is_lifted && self.was_punished_again(&given).await? {
                continue;
            }

            self.remove_infraction(&given).await?;
        }

        Ok(())
    }

    async fn was_punished_again(&self, given: &Infraction) -> Result<bool, Failure> {
        let lifting = match given.action {
            InfractionAction::Ban => InfractionAction::Unban,
            _ => InfractionAction::Unmute,
        };

        let mut connection = self.database.get().await?;
        let later: Option<i32> = infraction::table
            .filter(infraction::guild_id.eq(given.guild_id.to_string()))
            .filter(infraction::target_id.eq(given.target_id.to_string()))
            .filter(infraction::action.eq_any([given.action, lifting]))
            .filter(infraction::created_at.gt(given.created_at))
            .select(infraction::id)
            .first(&mut connection)
            .await
            .optional()?;

        Ok(later.is_some())
    }
}

/// Gets where each flagged message is, each message once.
pub fn flagged_messages<'s>(
    signals: impl Iterator<Item = (&'s str, Option<&'s str>)>,
) -> Vec<(MessageId, ChannelId)> {
    let mut messages: Vec<(MessageId, ChannelId)> = Vec::new();
    for (id, channel_id) in signals {
        let channel_id = channel_id.and_then(|id| id.parse().ok());
        if let (Ok(id), Some(channel_id)) = (id.parse(), channel_id)
            && !messages.iter().any(|(known, _)| *known == id)
        {
            messages.push((id, channel_id));
        }
    }

    messages
}

// Settling a server's cases: what they do, and then what their alerts show.

impl App {
    /// Runs what a server's cases want done, and brings their alerts up to date. One run goes at
    /// a time in each server, and what arrives meanwhile shares the next. Done once that run is.
    pub fn settle_cases(
        self: &Arc<Self>,
        guild_id: GuildId,
        changes: Changes,
    ) -> BoxFuture<'static, ()> {
        let mut settling = lock(&self.detecting.settling);
        let queued = settling.entry(guild_id).or_insert_with(|| {
            let (finish, done) = watch::channel(());
            let mut turn = self.detecting.settlements.join(guild_id);
            let app = Arc::clone(self);
            self.tasks.spawn(async move {
                turn.come().await;
                let queued = lock(&app.detecting.settling).remove(&guild_id);
                let changes = queued.map(|queued| queued.changes).unwrap_or_default();
                if let Err(failure) = app.settle_now(guild_id, changes).await {
                    app.report(&failure, CASE_WORK, Place::server(guild_id));
                }
                drop(finish);
            });

            Queued {
                changes: Changes::default(),
                done,
            }
        });

        let Changes {
            changed,
            banded,
            escalated,
        } = changes;
        queued.changes.changed.extend(changed);
        queued.changes.banded.extend(banded);
        queued.changes.escalated.extend(escalated);
        let mut done = queued.done.clone();
        drop(settling);

        Box::pin(async move {
            // It never says anything, and closes at the end.
            let _ = done.changed().await;
        })
    }

    fn settle_now(
        self: &Arc<Self>,
        guild_id: GuildId,
        changes: Changes,
    ) -> BoxFuture<'static, Result<(), Failure>> {
        let app = Arc::clone(self);

        // Asking Jev can settle more, so this has to be boxed.
        Box::pin(async move {
            let Changes {
                changed,
                banded,
                escalated,
            } = changes;
            let settings = app.settings.guild(guild_id).await?;
            let is_on = settings.data.detection.enabled;

            // Each run checks this, so nothing a flow left waiting runs while it's off, not even
            // after a restart.
            let cancelled = if is_on {
                Vec::new()
            } else {
                app.cancel_flow_actions(&settings).await?
            };
            let ran = app.run_case_actions(&settings).await?;
            let has_notified = |id: &i32| {
                let kinds = ran.get(id);
                kinds.is_some_and(|kinds| kinds.contains(&DetectionActionType::Notify))
            };
            let report = |result: Result<Outcome, Failure>| {
                if let Err(failure) = result {
                    app.report(&failure, CASE_WORK, Place::server(guild_id));
                }
            };

            let mut published = BTreeSet::new();
            if is_on {
                // Escalating alerts anew, whether or not the flow notifies.
                for id in escalated {
                    published.insert(id);
                    report(app.publish_alert(&settings, id).await);
                }

                // So does a new highest band, even without a new level that notifies.
                for id in banded {
                    let is_shown = published.contains(&id) || has_notified(&id);
                    if is_shown || !app.case_notifies(guild_id, id).await? {
                        continue;
                    }
                    published.insert(id);
                    report(app.publish_alert(&settings, id).await);
                }
            }

            let mut all = changed;
            all.extend(cancelled);
            all.extend(ran.keys());

            for id in all.difference(&published) {
                // An alert from this run already shows the case, unless more ran since.
                let only_publishes = ran.get(id).is_some_and(|kinds| {
                    kinds.iter().all(|kind| {
                        matches!(
                            kind,
                            DetectionActionType::Notify
                                | DetectionActionType::Log
                                | DetectionActionType::AskJev
                        )
                    })
                });

                if !(only_publishes && has_notified(id)) {
                    report(app.update_alert(&settings, *id).await);
                }
            }

            Ok(())
        })
    }

    /// Whether a case's flow wanted moderators told.
    async fn case_notifies(&self, guild_id: GuildId, id: i32) -> Result<bool, Failure> {
        use detection_action as action;

        let mut connection = self.database.get().await?;
        let found: Option<i32> = action::table
            .filter(action::guild_id.eq(guild_id.to_string()))
            .filter(action::case_id.eq(id))
            .filter(action::type_.eq(DetectionActionType::Notify))
            .filter(action::status.ne(DetectionActionStatus::Cancelled))
            .select(action::id)
            .first(&mut connection)
            .await
            .optional()?;

        Ok(found.is_some())
    }

    /// Brings the alerts that show deleted messages up to date.
    pub async fn show_deleted_messages(
        self: &Arc<Self>,
        guild_id: GuildId,
        ids: &[MessageId],
    ) -> Result<(), Failure> {
        use {detection_alert as alert, detection_case_signal as link, detection_signal as signal};

        let settings = self.settings.guild(guild_id).await?;
        if settings.data.detection.alerts.webhook.is_none() {
            return Ok(());
        }

        let mut changed = BTreeSet::new();

        for ids in ids.chunks(MESSAGE_BATCH) {
            let on_link = link::guild_id
                .eq(signal::guild_id)
                .and(link::signal_id.eq(signal::id));
            let ids = ids.iter().map(MessageId::to_string);

            let mut connection = self.database.get().await?;
            let cases: Vec<i32> = signal::table
                .inner_join(link::table.on(on_link))
                .filter(signal::guild_id.eq(guild_id.to_string()))
                .filter(signal::subject_type.eq(DetectionSubjectType::Message))
                .filter(signal::subject_id.eq_any(ids))
                .select(link::case_id)
                .distinct()
                .load(&mut connection)
                .await?;

            let found: Vec<i32> = alert::table
                .filter(alert::guild_id.eq(guild_id.to_string()))
                .filter(alert::case_id.eq_any(cases))
                .select(alert::case_id)
                .load(&mut connection)
                .await?;

            changed.extend(found);
        }

        if !changed.is_empty() {
            let changes = Changes {
                changed,
                ..Changes::default()
            };
            self.settle_cases(guild_id, changes).await;
        }

        Ok(())
    }

    /// Settles what was left waiting, and brings alerts up to date that fell behind.
    pub async fn maintain_cases(self: &Arc<Self>) -> Result<(), Failure> {
        use {detection_action as action, detection_alert as alert};

        let Some(_working) = self.detecting.maintaining.start(()) else {
            return Ok(());
        };

        let mut connection = self.database.get().await?;
        let is_waiting = action::status.eq(DetectionActionStatus::Pending);
        let is_undone = action::undo_status.is_not_null().and(
            action::undo_status
                .assume_not_null()
                .eq(DetectionUndoStatus::Pending),
        );
        let waiting: Vec<String> = action::table
            .filter(is_waiting.or(is_undone))
            .select(action::guild_id)
            .distinct()
            .load(&mut connection)
            .await?;

        let alerted: Vec<String> = alert::table
            .select(alert::guild_id)
            .distinct()
            .load(&mut connection)
            .await?;
        drop(connection);

        for id in distinct([waiting.clone(), alerted.clone()]) {
            let Some(guild_id) = id.parse().ok().filter(|id| self.cache.guild(*id).is_some())
            else {
                continue;
            };

            if waiting.contains(&id) {
                self.settle_cases(guild_id, Changes::default()).await;
            }

            if alerted.contains(&id)
                && let Err(failure) = self.sweep_alerts(guild_id).await
            {
                self.report(&failure, CASE_WORK, Place::server(guild_id));
            }
        }

        Ok(())
    }
}

/// How long an action can run before it must have been cut off.
pub const INTERRUPTED_AFTER: Duration = Duration::from_secs(10 * 60);

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn knows_when_a_threshold_is_still_reached() {
        let basis = |window| Basis {
            action: "Warn".to_owned(),
            r#type: "Automatic".to_owned(),
            count: 2,
            window_ms: window,
            since: Timestamp::UNIX_EPOCH,
            counted: vec![1],
        };

        let at = |times: &[i64]| {
            let times = times
                .iter()
                .map(|at| Timestamp::from_millisecond(*at).unwrap());
            times.collect::<Vec<_>>()
        };

        assert!(!basis(None).is_reached(at(&[1])));
        assert!(basis(None).is_reached(at(&[1, 999])));
        assert!(!basis(Some(10)).is_reached(at(&[30, 1, 15])));
        assert!(basis(Some(15)).is_reached(at(&[30, 1, 15])));
    }
}
