//! Punishments that moderators give, and lift.

use std::sync::Arc;

use jiff::Timestamp;
use repaint_config::{MAX_MUTE_DURATION, MIN_MUTE_DURATION};
use repaint_database::tables::InfractionAction;
use repaint_responses::{Object, Rendered};
use repaint_text::{is_permanent, length, parse_duration};
use serde_json::{Value, json};
use twilight_model::guild::Permissions;

use super::{
    Infraction, MAX_REASON_LENGTH, MessageEvidence, NewEvidence, Person, evidence::MediaUpload,
    evidence_variables, infraction_variables, key, purge::PreparedPurge, queries,
    queries::NewInfraction,
};
use crate::{
    app::App,
    audit_log::{Actor, Event},
    cache::member::Member,
    error_log::{Problem, Report},
    handling::{Failure, Place, Reply},
    settings::GuildSettings,
    variables::{iso, object},
};

/// A punishment a moderator asked for.
pub struct Punishment {
    pub action: InfractionAction,
    /// For anything but a ban or its end, a member.
    pub target: Person,
    pub executor: Arc<Member>,
    pub reason: Option<String>,
    /// How long it lasts, as it was typed. None follows the server's settings.
    pub expiration: Option<String>,
    /// Who the audit log names, when that isn't just the moderator.
    pub actor: Option<Actor>,
    pub evidence: Vec<NewEvidence>,
    pub media: Option<MediaUpload>,
    /// A message to keep as evidence once they're punished, before any is deleted.
    pub message: Option<MessageEvidence>,
    /// The target's messages to delete once they're punished.
    pub purge: Option<PreparedPurge>,
}

/// How a punishment went.
pub struct Outcome {
    /// What to tell the moderator.
    pub reply: Reply,
    pub infraction: Option<Infraction>,
    /// The message that says why it wasn't given.
    pub refusal: Option<String>,
}

impl Punishment {
    pub fn new(action: InfractionAction, target: Person, executor: Arc<Member>) -> Self {
        Self {
            action,
            target,
            executor,
            reason: None,
            expiration: None,
            actor: None,
            evidence: Vec::new(),
            media: None,
            message: None,
            purge: None,
        }
    }
}

/// What Discord wants before it lets anyone give a punishment, and what messages call it.
fn permission(action: InfractionAction) -> Option<(Permissions, &'static str)> {
    match action {
        InfractionAction::Warn => None,
        InfractionAction::Mute | InfractionAction::Unmute => {
            Some((Permissions::MODERATE_MEMBERS, "Moderate Members"))
        }
        InfractionAction::Kick => Some((Permissions::KICK_MEMBERS, "Kick Members")),
        InfractionAction::Ban | InfractionAction::Unban => {
            Some((Permissions::BAN_MEMBERS, "Ban Members"))
        }
    }
}

impl App {
    /// Punishes someone, or lifts their punishment, for a moderator.
    ///
    /// # Errors
    ///
    /// Returns an error when Discord or the database can't say whether it's allowed. Once it was
    /// tried, how it went is in the outcome.
    pub async fn punish(
        self: &Arc<Self>,
        settings: &Arc<GuildSettings>,
        mut data: Punishment,
    ) -> Result<Outcome, Failure> {
        let Some(media) = data.media.take() else {
            return self.punish_without_files(settings, data).await;
        };

        // Discord's links to the files may stop working once the message is gone, so they're
        // downloaded while the member is punished.
        let executor = Arc::clone(&data.executor);
        let upload = media.start(self, settings, &executor);
        let mut outcome = self.punish_without_files(settings, data).await?;
        if let Some(infraction) = outcome.infraction.clone() {
            let (app, settings) = (Arc::clone(self), Arc::clone(settings));
            outcome.reply.follow_up = Some(Box::pin(async move {
                Ok(app
                    .save_files(&settings, &executor, infraction, upload)
                    .await)
            }));
        }
        Ok(outcome)
    }

    async fn punish_without_files(
        self: &Arc<Self>,
        settings: &Arc<GuildSettings>,
        data: Punishment,
    ) -> Result<Outcome, Failure> {
        let (action, guild_id) = (data.action, settings.id);
        let (target, target_id) = (&data.target, data.target.id());
        let executor = Person::Member(Arc::clone(&data.executor));
        let mut variables = self.describe("executor", guild_id, &executor);
        variables.extend(self.describe("target", guild_id, target));
        let refuse = |reason: &str, variables: Object| {
            let refusal = format!("{}.{reason}", key(action));
            Ok(Outcome {
                reply: settings.reply(&refusal, variables)?,
                infraction: None,
                refusal: Some(refusal),
            })
        };

        if let Some((reason, more)) = self.find_refusal(settings, &data).await? {
            variables.extend(more);
            return refuse(reason, variables);
        }
        let expires_at = match find_expiration(settings, &data) {
            Ok(expires_at) => expires_at,
            Err(reason) => return refuse(reason, variables),
        };

        let new = NewInfraction {
            guild_id,
            target_id,
            executor_id: data.executor.id(),
            action,
            reason: data.reason.as_deref().filter(|reason| !reason.is_empty()),
            expires_at,
            flag: None,
            created_at: None,
            threshold_key: None,
            threshold_basis: None,
            audit_log_id: None,
        };
        let stored = queries::store(&self.database, new).await?;
        let infraction = stored.ok_or_else(|| Failure::Other("nothing was saved".to_owned()))?;
        variables.extend(infraction_variables(&infraction));

        // They can't be messaged once they're gone, so that goes first, with its evidence.
        let removes = matches!(action, InfractionAction::Kick | InfractionAction::Ban);
        let mut evidence = Vec::new();
        if removes {
            evidence = self
                .store_evidence(&infraction, data.executor.id(), &data.evidence)
                .await?;
            variables.extend(evidence_variables("infraction_evidence", &evidence, 1));
            if target.member().is_some() {
                self.following.messages.wait(&(guild_id, target_id)).await;
                let key = format!("{}.user_notify", key(action));
                self.notify_punished(settings, &infraction, &key, variables.clone(), None)
                    .await;
            }
        }

        let applied = async {
            // Saved before the ban, so a temporary ban can't be left without its end.
            if let (InfractionAction::Ban, Some(at)) = (action, expires_at) {
                let mut connection = self.database.get().await?;
                queries::schedule_removal(&mut connection, &infraction, at).await?;
            }
            let reason = self.punishment_reason(settings, &data.executor, &infraction);
            self.apply(&infraction, 0, reason.as_deref()).await
        };
        if let Err(failure) = applied.await {
            let operation = format!("Could not {} the target.", key(action));
            self.report(&failure, &operation, Place::member(guild_id, target_id));
            self.delete_infractions(guild_id, &[infraction.id]).await?;
            if action == InfractionAction::Ban {
                let mut connection = self.database.get().await?;
                queries::delete_removals(&mut connection, guild_id, target_id, action).await?;
            }
            return refuse("failed", variables);
        }
        if action == InfractionAction::Unban {
            let mut connection = self.database.get().await?;
            let ended = InfractionAction::Ban;
            queries::delete_removals(&mut connection, guild_id, target_id, ended).await?;
        }
        if !removes {
            evidence = self
                .store_evidence(&infraction, data.executor.id(), &data.evidence)
                .await?;
            variables.extend(evidence_variables("infraction_evidence", &evidence, 1));
        }

        let is_lifted = matches!(action, InfractionAction::Unmute | InfractionAction::Unban);
        if !is_lifted {
            let (own, target) = (Arc::clone(settings), target.clone());
            let thresholds = self.run_thresholds(own, target, infraction.clone(), false);
            self.tasks.spawn(thresholds);
        }
        self.run_actions(settings, &infraction, target, &executor);
        let actor = data.actor;
        let actor = actor.unwrap_or_else(|| Actor::moderator(data.executor.id()));
        self.audit.record(Event::punished(&infraction, actor));

        // It starts now that they're punished, and the answer doesn't wait for it.
        let (message, purge) = (data.message, data.purge);
        let purged = (message.is_some() || purge.is_some()).then(|| {
            let (app, own) = (Arc::clone(self), Arc::clone(settings));
            self.tasks.spawn(keep_and_purge(app, own, message, purge))
        });
        let reply = settings.reply(&format!("{}.done", key(action)), variables.clone())?;
        let (app, own) = (Arc::clone(self), Arc::clone(settings));
        let (punished, executor_id) = (infraction.clone(), data.executor.id());
        self.follow_up(guild_id, target_id, async move {
            if !removes && action != InfractionAction::Unban {
                let key = format!("{}.user_notify", key(action));
                app.notify_punished(&own, &punished, &key, variables.clone(), None)
                    .await;
            }
            let purged = match purged {
                Some(purged) => purged.await.unwrap_or_default(),
                None => Vec::new(),
            };
            if !purged.is_empty() {
                match app.store_evidence(&punished, executor_id, &purged).await {
                    Ok(added) => evidence.extend(added),
                    Err(failure) => {
                        let place = Place::member(own.id, punished.target_id);
                        app.report(&failure, "Add a punishment's purge to its evidence.", place);
                    }
                }
                variables.extend(evidence_variables("infraction_evidence", &evidence, 1));
            }
            app.log_punishment(&own, &punished, variables).await;
        });

        Ok(Outcome {
            reply,
            infraction: Some(infraction),
            refusal: None,
        })
    }

    /// Finds why a punishment can't be given, as the end of its message's name, with what that
    /// message needs.
    async fn find_refusal(
        &self,
        settings: &GuildSettings,
        data: &Punishment,
    ) -> Result<Option<(&'static str, Object)>, Failure> {
        let (action, guild_id) = (data.action, settings.id);
        let target_id = data.target.id();
        let member = data.target.member();
        let refuse = |reason| Ok(Some((reason, Object::new())));

        if action != InfractionAction::Unban {
            if target_id == data.executor.id() {
                return refuse("self");
            }
            if self.cache.me().is_some_and(|me| me.user.id == target_id) {
                return refuse("bot");
            }
        }
        if let Some(member) = member.filter(|_| action != InfractionAction::Unban) {
            let permissions = self.cache.permissions(guild_id, member);
            if action == InfractionAction::Mute && permissions.contains(Permissions::ADMINISTRATOR)
            {
                return refuse("admin");
            }
            if settings.is_immune(member, action) {
                return refuse("immune");
            }
            if !self.cache.outranks(guild_id, &data.executor, member) {
                return refuse("hierarchy");
            }
        }

        if let Some((permission, name)) = permission(action) {
            let myself = self.myself(guild_id).await?;
            let record = |why: &str| {
                let operation = format!("Could not {} the target: {why}.", key(action));
                self.errors.record(Report {
                    target_id: Some(target_id.cast()),
                    ..Report::new(guild_id, Problem::MissingPermissions, &operation)
                });
            };
            let is_below = |member: &Arc<Member>| self.cache.outranks(guild_id, &myself, member);
            if action != InfractionAction::Unban && !member.is_none_or(is_below) {
                record("role hierarchy");
                return refuse("bot_hierarchy");
            }
            if !self
                .cache
                .permissions(guild_id, &myself)
                .contains(permission)
            {
                record("missing permissions");
                let more = object!({ "permission_name": name });
                return Ok(Some(("bot_permission", more)));
            }
        }

        match action {
            InfractionAction::Ban if self.discord.ban(guild_id, target_id).await?.is_some() => {
                return refuse("already_banned");
            }
            InfractionAction::Unban if self.discord.ban(guild_id, target_id).await?.is_none() => {
                return refuse("not_banned");
            }
            InfractionAction::Unmute if !member.is_some_and(|member| member.is_timed_out()) => {
                return refuse("not_muted");
            }
            _ => {}
        }

        let reason = data.reason.as_deref().unwrap_or_default();
        if length(reason) > MAX_REASON_LENGTH {
            return refuse("reason_too_long");
        }
        if reason.is_empty() && settings.requires_reason(action) {
            return refuse("reason_required");
        }
        Ok(None)
    }

    /// Has Discord do what an infraction says.
    ///
    /// # Arguments
    ///
    /// * `delete_seconds` - How much of their latest messages a ban deletes.
    pub(super) async fn apply(
        &self,
        infraction: &Infraction,
        delete_seconds: i64,
        reason: Option<&str>,
    ) -> Result<(), Failure> {
        let (guild_id, id) = (infraction.guild_id, infraction.target_id);
        let discord = &self.discord;
        match infraction.action {
            InfractionAction::Warn => {}
            InfractionAction::Mute | InfractionAction::Unmute => {
                let until = infraction.expires_at.map(timeout_until);
                let changes = json!({ "communication_disabled_until": until });
                discord.edit_member(guild_id, id, &changes, reason).await?;
            }
            InfractionAction::Kick => discord.kick(guild_id, id, reason).await?,
            InfractionAction::Ban => {
                let banned = discord.create_ban(guild_id, id, delete_seconds, reason);
                banned.await?;
            }
            InfractionAction::Unban => discord.remove_ban(guild_id, id, reason).await?,
        }
        Ok(())
    }

    /// Adds a punishment's files to its evidence once they're saved, and says which couldn't be.
    async fn save_files(
        self: &Arc<Self>,
        settings: &Arc<GuildSettings>,
        executor: &Arc<Member>,
        infraction: Infraction,
        upload: super::evidence::RunningUpload,
    ) -> Option<Rendered> {
        let (guild_id, id) = (infraction.guild_id, infraction.id);
        let line = (guild_id, infraction.target_id);
        let place = Place::member(guild_id, infraction.target_id);
        let saved = upload.finish(infraction).await;

        let shown = async {
            if !saved.stored.is_empty() {
                // The log has to be sent before it can be edited to show the files.
                self.following.messages.wait(&line).await;
                if let Some(infraction) = self.infraction(guild_id, id).await? {
                    let stored = saved.stored.clone();
                    self.add_evidence(settings, &infraction, executor, &[], stored)
                        .await?;
                }
            }
            let failure = saved.explain(settings, self, executor, id)?;
            Ok(failure.and_then(|reply| reply.message))
        };
        shown.await.unwrap_or_else(|failure| {
            self.report(&failure, "Show a punishment's files in its log.", place);
            None
        })
    }
}

/// Keeps a message, deletes others, and gets the evidence for both.
async fn keep_and_purge(
    app: Arc<App>,
    settings: Arc<GuildSettings>,
    message: Option<MessageEvidence>,
    purge: Option<PreparedPurge>,
) -> Vec<NewEvidence> {
    let mut evidence = Vec::new();
    let is_kept = message.is_some();
    if let Some(message) = message {
        evidence.push(message.save(&app, &settings).await);
    }
    if let Some(purge) = purge {
        // A purge of only that message would repeat its transcript.
        let repeats = is_kept && purge.is_only_replied();
        let purged = purge.run(app, settings).await;
        evidence.extend(purged.into_iter().filter(|_| !repeats));
    }
    evidence
}

/// Works out when a punishment ends, or why it can't be given.
fn find_expiration(
    settings: &GuildSettings,
    data: &Punishment,
) -> Result<Option<Timestamp>, &'static str> {
    const INVALID: &str = "invalid_expiration";
    let action = data.action;
    let typed = data.expiration.as_deref();
    let expiration = typed.or_else(|| settings.default_expiration(action));
    match action {
        InfractionAction::Warn | InfractionAction::Ban => {
            let Some(expiration) =
                expiration.filter(|text| !is_permanent(repaint_text::trim(text)))
            else {
                return Ok(None);
            };
            let duration = parse_duration(expiration).ok_or(INVALID)?;
            if action == InfractionAction::Ban && duration <= 0.0 {
                return Err(INVALID);
            }
            until(duration).map(Some).ok_or(INVALID)
        }
        InfractionAction::Mute => {
            let expiration = expiration.ok_or("expiration_required")?;
            let allowed = MIN_MUTE_DURATION as f64..=MAX_MUTE_DURATION as f64;
            let duration = parse_duration(expiration).filter(|length| allowed.contains(length));
            duration.and_then(until).map(Some).ok_or(INVALID)
        }
        _ => Ok(None),
    }
}

/// Gets the time a number of milliseconds from now, or none when it's too far away to write down.
pub fn until(milliseconds: f64) -> Option<Timestamp> {
    let now = Timestamp::now().as_millisecond();
    Timestamp::from_millisecond(now.checked_add(milliseconds as i64)?).ok()
}

/// Writes the end of a timeout. Discord counts from when it gets the request and refuses more
/// than 28 days, so the longest is a minute shorter.
pub(super) fn timeout_until(until: Timestamp) -> Value {
    let latest = Timestamp::now().as_millisecond() + MAX_MUTE_DURATION - 60_000;
    let until = until.as_millisecond().min(latest);
    iso(Timestamp::from_millisecond(until).unwrap_or_default()).into()
}
