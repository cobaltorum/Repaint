//! Punishments that moderators give, and lift.

use std::{future::Future, sync::Arc};

use futures_util::future::BoxFuture;
use jiff::Timestamp;
use repaint_config::{
    MAX_MUTE_DURATION, MIN_MUTE_DURATION,
    moderation::{
        CountedKind, CountedSource, InfractionAction as Action, ManagementNotification,
        MessageAction, Threshold, ThresholdAction,
    },
};
use repaint_database::tables::{AuditActorType, EvidenceKind, InfractionAction, InfractionFlag};
use repaint_responses::{Object, Rendered};
use repaint_service::warning;
use repaint_text::{format_duration, is_permanent, length, parse_duration};
use serde_json::{Value, json};
use twilight_model::guild::Permissions;

use super::{
    Infraction, MAX_REASON_LENGTH, MessageEvidence, NewEvidence, Person,
    evidence_files::MediaUpload,
    evidence_variables, infraction_variables, key, kind, log_key,
    queries::{self, NewInfraction},
};
use crate::{
    app::App,
    lib::{
        actions::RoleChange,
        audit_log::{Actor, Event},
        cache::Member,
        discord::WebhookMessage,
        error_log::{Problem, Report},
        handling::{Failure, Flag, Place, Reply},
        logging::Category,
        purge::{Purge, PurgeCause},
        settings::GuildSettings,
        utils::{ChannelId, GuildId, MessageId, UserId},
        variables::{iso, member_variables, object},
    },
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
pub fn permission(action: InfractionAction) -> Option<(Permissions, &'static str)> {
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

/// What someone needs in Discord to punish from the dashboard, where no command runs that could
/// say who may.
pub fn dashboard_permission(action: InfractionAction) -> (Permissions, &'static str) {
    match action {
        InfractionAction::Kick => (Permissions::KICK_MEMBERS, "Kick Members"),
        InfractionAction::Ban | InfractionAction::Unban => {
            (Permissions::BAN_MEMBERS, "Ban Members")
        }
        InfractionAction::Warn | InfractionAction::Mute | InfractionAction::Unmute => {
            (Permissions::MODERATE_MEMBERS, "Timeout Members")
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
            let app = Arc::clone(self);
            let settings = Arc::clone(settings);
            outcome.reply.follow_up = Some(Box::pin(async move {
                Ok(app
                    .save_files(&settings, &executor, infraction, upload)
                    .await)
            }));
        }

        Ok(outcome)
    }

    /// Reports a punishment that couldn't be applied, and removes what was stored for it.
    async fn withdraw_punishment(
        &self,
        infraction: &Infraction,
        failure: &Failure,
    ) -> Result<(), Failure> {
        let guild_id = infraction.guild_id;
        let target_id = infraction.target_id;
        let action = infraction.action;

        let operation = format!("Could not {} the target.", key(action));
        self.report(failure, &operation, Place::member(guild_id, target_id));
        self.delete_infractions(guild_id, &[infraction.id]).await?;

        if action == InfractionAction::Ban {
            let mut connection = self.database.get().await?;
            queries::delete_removals(&mut connection, guild_id, target_id, action).await?;
        }

        Ok(())
    }

    async fn punish_without_files(
        self: &Arc<Self>,
        settings: &Arc<GuildSettings>,
        data: Punishment,
    ) -> Result<Outcome, Failure> {
        let action = data.action;
        let guild_id = settings.id;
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

        let infraction = self.store_infraction(new).await?;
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
                self.schedule_end(&infraction, at).await?;
            }
            let reason = self.punishment_reason(settings, &data.executor, &infraction);
            self.apply(&infraction, 0, reason.as_deref()).await
        };

        if let Err(failure) = applied.await {
            self.withdraw_punishment(&infraction, &failure).await?;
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
            let own = Arc::clone(settings);
            let target = target.clone();
            let thresholds = self.run_thresholds(own, target, infraction.clone(), false);
            self.tasks.spawn(thresholds);
        }

        self.run_actions(settings, &infraction, target, &executor);
        let actor = data
            .actor
            .unwrap_or_else(|| Actor::moderator(data.executor.id()));
        self.audit.record(Event::punished(&infraction, actor));

        // It starts now that they're punished, and the answer doesn't wait for it.
        let message = data.message;
        let purge = data.purge;
        let purged = (message.is_some() || purge.is_some()).then(|| {
            let app = Arc::clone(self);
            let own = Arc::clone(settings);
            self.tasks.spawn(keep_and_purge(app, own, message, purge))
        });
        let reply = settings.reply(&format!("{}.done", key(action)), variables.clone())?;
        let app = Arc::clone(self);

        let own = Arc::clone(settings);
        let punished = infraction.clone();
        let executor_id = data.executor.id();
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
                let operation = "Add a punishment's purge to its evidence.";
                let added = app
                    .try_store_evidence(&punished, executor_id, &purged, operation)
                    .await;
                evidence.extend(added);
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
        let action = data.action;
        let guild_id = settings.id;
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
    pub async fn apply(
        &self,
        infraction: &Infraction,
        delete_seconds: i64,
        reason: Option<&str>,
    ) -> Result<(), Failure> {
        let guild_id = infraction.guild_id;
        let id = infraction.target_id;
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
        upload: super::evidence_files::RunningUpload,
    ) -> Option<Rendered> {
        let guild_id = infraction.guild_id;
        let id = infraction.id;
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
pub fn timeout_until(until: Timestamp) -> Value {
    let latest = Timestamp::now().as_millisecond() + MAX_MUTE_DURATION - 60_000;
    let until = until.as_millisecond().min(latest);
    iso(Timestamp::from_millisecond(until).unwrap_or_default()).into()
}

// What follows a punishment: telling its member, logging it, and what the server set to happen.

impl App {
    /// Does something about a member's punishments once all that was asked before is done.
    pub fn follow_up(
        self: &Arc<Self>,
        guild_id: GuildId,
        target_id: UserId,
        work: impl Future<Output = ()> + Send + 'static,
    ) {
        let mut turn = self.following.messages.join((guild_id, target_id));
        self.tasks.spawn(async move {
            turn.come().await;
            work.await;
        });
    }

    /// Tells a member about their punishment, unless the server doesn't want that.
    ///
    /// # Arguments
    ///
    /// * `is_wanted` - What the rule that punished them says, which goes before the server's
    ///   settings.
    pub async fn notify_punished(
        &self,
        settings: &GuildSettings,
        infraction: &Infraction,
        key: &str,
        variables: Object,
        is_wanted: Option<bool>,
    ) {
        let told = &settings.data.infractions.notify_target_on;
        if is_wanted.unwrap_or_else(|| told.contains(&kind(infraction.action))) {
            self.notify(settings, infraction.target_id, key, variables)
                .await;
        }
    }

    /// Tells a member that their infraction changed, unless the server doesn't want that.
    pub async fn notify_changed(
        &self,
        settings: &GuildSettings,
        target_id: UserId,
        change: ManagementNotification,
        key: &str,
        variables: Object,
    ) {
        let told = &settings.data.infractions.notify_target_on_management;
        if told.contains(&change) {
            self.notify(settings, target_id, key, variables).await;
        }
    }

    /// Tells a member that their infraction changed, and logs that.
    ///
    /// # Arguments
    ///
    /// * `name` - What the change's messages are called, such as `delete_infraction`.
    pub fn follow_change(
        self: &Arc<Self>,
        settings: &Arc<GuildSettings>,
        infraction: &Infraction,
        change: ManagementNotification,
        name: &'static str,
        variables: Object,
    ) {
        let app = Arc::clone(self);
        let settings = Arc::clone(settings);
        let target_id = infraction.target_id;
        self.tasks.spawn(async move {
            let told = format!("{name}.user_notify");
            let logged = format!("logging.{name}");
            let notified =
                app.notify_changed(&settings, target_id, change, &told, variables.clone());
            let category = Category::Infractions;
            let logs = app.send_log(&settings, category, &logged, variables, &[]);
            tokio::join!(notified, logs);
        });
    }

    async fn notify(&self, settings: &GuildSettings, id: UserId, key: &str, variables: Object) {
        let place = Place {
            response_key: Some(key),
            ..Place::member(settings.id, id)
        };
        const OPERATION: &str = "Render an infraction notification.";
        let body = match settings.render(key, variables) {
            Ok(Rendered::Ready { body, .. }) => body,
            Ok(Rendered::Invalid(_)) => return self.report_message(settings.id, place, OPERATION),
            Ok(Rendered::Skipped(_)) => return,
            Err(error) => {
                self.report(&error.into(), OPERATION, place);
                return;
            }
        };

        match self.discord.message_user(id, &body).await {
            Ok(_) => {}
            Err(error) if error.is_unreachable_user() => {}
            Err(error) => {
                self.report(&error.into(), "Send an infraction notification.", place);
            }
        }
    }

    /// Logs a punishment, and remembers where, so its log can show evidence that's added later.
    pub async fn log_punishment(
        &self,
        settings: &GuildSettings,
        infraction: &Infraction,
        variables: Object,
    ) {
        let key = log_key(infraction.action);
        let sent = self
            .send_log(settings, Category::Infractions, &key, variables, &[])
            .await;
        let mut urls = sent.iter().map(|message| link(settings.id, message));
        let Some(url) = urls.next() else { return };

        let copies: Vec<_> = urls.collect();

        let saved = async {
            let mut connection = self.database.get().await?;
            queries::set_log(&mut connection, settings.id, infraction.id, &url, &copies).await?;
            Ok::<_, Failure>(())
        };

        if let Err(failure) = saved.await {
            let id = infraction.id;
            warning!("Couldn't remember where infraction {id} was logged: {failure}.");
        }
    }

    /// Does what the server set to happen after a punishment, once that of the member's earlier
    /// ones is done.
    pub fn run_actions(
        self: &Arc<Self>,
        settings: &Arc<GuildSettings>,
        infraction: &Infraction,
        target: &Person,
        executor: &Person,
    ) {
        let actions = &settings.data.infractions.actions;
        let own = |actions: &[Action]| actions.to_vec();
        let messages = |actions: &[MessageAction]| {
            let actions = actions.iter().cloned();
            let as_any = |MessageAction::CreateMessage(message)| Action::CreateMessage(message);
            actions.map(as_any).collect()
        };
        let actions: Vec<Action> = match infraction.action {
            InfractionAction::Warn => own(&actions.Warn),
            InfractionAction::Mute => own(&actions.Mute),
            InfractionAction::Unmute => own(&actions.Unmute),
            InfractionAction::Kick => messages(&actions.Kick),
            InfractionAction::Ban => messages(&actions.Ban),
            InfractionAction::Unban => messages(&actions.Unban),
        };
        if actions.is_empty() {
            return;
        }

        let mut variables = self.describe("executor", settings.id, executor);
        variables.extend(self.describe("target", settings.id, target));
        variables.extend(infraction_variables(infraction));
        let line = (settings.id, infraction.target_id);
        let mut turn = self.following.actions.join(line);

        let app = Arc::clone(self);
        let settings = Arc::clone(settings);
        let infraction = infraction.clone();
        self.tasks.spawn(async move {
            turn.come().await;
            for (index, action) in actions.iter().enumerate() {
                let done = app.run_action(&settings, &infraction, action, index, &variables);
                if let Err(failure) = done.await {
                    let place = Place {
                        command: Some(action_name(action)),
                        ..Place::member(settings.id, infraction.target_id)
                    };
                    let operation = "Could not execute an additional infraction action.";
                    app.report(&failure, operation, place);
                }
            }
        });
    }

    async fn run_action(
        self: &Arc<Self>,
        settings: &GuildSettings,
        infraction: &Infraction,
        action: &Action,
        index: usize,
        variables: &Object,
    ) -> Result<(), Failure> {
        let (change, roles) = match action {
            Action::AddRoles(change) => (RoleChange::Add, &change.roles),
            Action::RemoveRoles(change) => (RoleChange::Remove, &change.roles),
            Action::SetRoles(change) => (RoleChange::Set, &change.roles),
            Action::CreateMessage(message) => {
                let place = format!("{}:{index}", infraction.action.name());
                let body = match settings.render_infraction(&place, variables.clone())? {
                    Some(Rendered::Ready { body, .. }) => body,
                    Some(Rendered::Invalid(_)) => {
                        let place = Place::member(settings.id, infraction.target_id);
                        let operation = "Render an additional infraction action message.";
                        self.report_message(settings.id, place, operation);
                        return Ok(());
                    }
                    Some(Rendered::Skipped(_)) | None => return Ok(()),
                };

                self.post_action_message(settings.id, &message.delivery, body, variables)
                    .await?;

                return Ok(());
            }
        };

        let id = infraction.target_id;
        let member = self.discord.fresh_member(settings.id, id).await?;
        if let Some(member) = member {
            let reason = format!("Custom action for infraction {}", infraction.id);
            self.change_roles(settings.id, &member, change, roles, &reason)
                .await?;
        }

        Ok(())
    }
}

fn action_name(action: &Action) -> &'static str {
    match action {
        Action::AddRoles(_) => "AddRoles",
        Action::RemoveRoles(_) => "RemoveRoles",
        Action::SetRoles(_) => "SetRoles",
        Action::CreateMessage(_) => "CreateMessage",
    }
}

fn link(guild_id: GuildId, message: &WebhookMessage) -> String {
    let channel_id = message.channel_id;
    let id = message.id;
    format!("https://discord.com/channels/{guild_id}/{channel_id}/{id}")
}

// Deleting the messages of someone who's being punished.

/// The most messages that go with a punishment.
const MOST: f64 = 100.0;

/// What it takes to delete someone's messages.
pub const PURGE_PERMISSIONS: Permissions = Permissions::VIEW_CHANNEL
    .union(Permissions::READ_MESSAGE_HISTORY)
    .union(Permissions::MANAGE_MESSAGES);

pub const PURGE_FLAG: Flag = Flag::value(&["messages", "m", "purge"]);

pub fn purge_option() -> Value {
    json!({
        "name": "purge",
        "type": 4,
        "description": "Delete the target's last messages in this channel, from 1 to 100.",
        "required": false,
        "min_value": 1,
        "max_value": MOST as u8,
    })
}

/// Messages to delete along with a punishment.
pub struct PurgeRequest<'a> {
    pub count: Option<f64>,
    pub channel_id: Option<ChannelId>,
    pub target_id: UserId,
    /// The target's message that the command replied to, which goes first.
    pub replied_id: Option<MessageId>,
    pub executor: &'a Arc<Member>,
}

/// Messages that go once their author is punished.
pub struct PreparedPurge {
    channel_id: ChannelId,
    target_id: UserId,
    replied_id: Option<MessageId>,
    count: usize,
    executor: Arc<Member>,
}

impl App {
    /// Checks whether messages can be deleted along with a punishment.
    ///
    /// # Returns
    ///
    /// What to delete, if anything was asked for, or the reply that says why they can't be.
    pub async fn prepare_purge(
        self: &Arc<Self>,
        settings: &Arc<GuildSettings>,
        request: PurgeRequest<'_>,
    ) -> Result<Result<Option<PreparedPurge>, Reply>, Failure> {
        let refuse = |key, variables| Ok(Err(settings.reply(key, variables)?));
        let Some(count) = request.count else {
            return Ok(Ok(None));
        };
        if count.fract() != 0.0 || !(1.0..=MOST).contains(&count) {
            return refuse("purge.punishment_invalid_count", object!({}));
        }

        let channel = match request.channel_id {
            Some(id) => self.discord.channel(settings.id, id).await.ok().flatten(),
            None => None,
        };
        let Some(channel) = channel.filter(|channel| channel.has_messages()) else {
            return refuse("purge.invalid_channel", object!({}));
        };

        let executor = request.executor;
        let target_id = request.target_id;
        let variables = || {
            let mut variables = member_variables("executor", &self.cache, settings.id, executor);
            variables.extend(object!({
                "channel_id": channel.id,
                "channel_mention": format!("<#{}>", channel.id),
                "user_id": target_id,
                "user_mention": format!("<@{target_id}>"),
                "purge_requested": count as u8,
                "purge_scanned": 0,
            }));
            variables
        };

        let may_purge = |member: &Member| {
            let cache = &self.cache;
            let permissions = cache.channel_permissions(settings.id, channel.id, member);
            permissions.is_some_and(|permissions| permissions.contains(PURGE_PERMISSIONS))
        };
        if !may_purge(executor) {
            return refuse("purge.permission_denied", variables());
        }

        let myself = self.myself(settings.id).await;
        if !myself.is_ok_and(|myself| may_purge(&myself)) {
            return refuse("purge.bot_permission_denied", variables());
        }

        Ok(Ok(Some(PreparedPurge {
            channel_id: channel.id,
            target_id,
            replied_id: request.replied_id,
            count: count as usize,
            executor: Arc::clone(executor),
        })))
    }
}

impl PreparedPurge {
    /// Whether it's only about the message that was replied to.
    pub(super) fn is_only_replied(&self) -> bool {
        self.replied_id.is_some() && self.count == 1
    }

    /// Deletes the messages, and gets the evidence for that.
    pub(super) async fn run(self, app: Arc<App>, settings: Arc<GuildSettings>) -> Vec<NewEvidence> {
        let purged = self.delete(&app, &settings).await;
        purged.unwrap_or_else(|failure| {
            let place = Place {
                channel_id: Some(self.channel_id),
                ..Place::server(settings.id)
            };
            app.report(&failure, "Purge messages with a punishment.", place);
            Vec::new()
        })
    }

    async fn delete(
        &self,
        app: &Arc<App>,
        settings: &Arc<GuildSettings>,
    ) -> Result<Vec<NewEvidence>, Failure> {
        let channel_id = self.channel_id;
        let (ids, messages) = app
            .latest_messages(
                settings,
                channel_id,
                self.target_id,
                self.replied_id,
                self.count,
            )
            .await?;

        let reason = purge_reason(&self.executor);
        let purge = Purge {
            channel_id,
            ids,
            messages,
            reason: &reason,
            actor_id: self.executor.id(),
        };

        let purged = app.purge(settings, purge).await?;
        let url = app
            .record_purge(settings, channel_id, &purged, PurgeCause::Punishment)
            .await
            .unwrap_or_default()
            .filter(|_| settings.data.infractions.purge_evidence);
        let evidence = url.map(|url| NewEvidence {
            kind: EvidenceKind::Link,
            content: url,
        });

        Ok(evidence.into_iter().collect())
    }
}

/// Says who had messages deleted.
pub fn purge_reason(executor: &Member) -> String {
    let name = &executor.user.username;
    format!("Purge issued by @{name} ({})", executor.id())
}

// Punishments Repaint gives by itself, and the thresholds that lead to them.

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
        let action = *action;
        let guild_id = settings.id;
        let target_id = target.id();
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
        let app = Arc::clone(self);
        let own = Arc::clone(settings);
        let infraction_ = infraction.clone();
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
    pub fn run_thresholds(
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
                        command: Some(threshold_action_name(action)),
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

fn before(time: Timestamp, milliseconds: i64) -> Timestamp {
    let time = time.as_millisecond().saturating_sub(milliseconds);
    Timestamp::from_millisecond(time).unwrap_or(Timestamp::MIN)
}

fn threshold_action_name(action: &ThresholdAction) -> &'static str {
    match action {
        ThresholdAction::CreateInfractions(_) => "CreateInfractions",
        ThresholdAction::AddRoles(_) => "AddRoles",
        ThresholdAction::RemoveRoles(_) => "RemoveRoles",
        ThresholdAction::SetRoles(_) => "SetRoles",
        ThresholdAction::CreateMessage(_) => "CreateMessage",
        ThresholdAction::DirectMessage(_) => "DirectMessage",
    }
}
