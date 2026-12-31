//! What a reaction does.

use std::{cmp::Reverse, collections::HashMap, sync::Arc};

use repaint_database::tables::{EvidenceKind, InfractionAction, InfractionFlag};
use repaint_responses::Object;
use repaint_text::format_duration;
use serde_json::json;
use twilight_model::guild::Permissions;

use super::{QuickAction, QuickMute, QuickPurge, Reaction, may_use, works_in};
use crate::{
    app::App,
    audit_log::{Actor, Event},
    cache::{channel::Channel, member::Member},
    discord::File,
    error_log::{Problem, Report},
    handling::{Failure, Place},
    ids::{ChannelId, GuildId, MessageId, UserId},
    infractions::{
        NewEvidence, NewInfraction, Person, evidence_variables, infraction_variables, until,
    },
    logging::Category,
    permissions::Delegated,
    purge::{Purge, PurgeCause, Purged},
    search::content,
    settings::GuildSettings,
    variables::{object, utc_date},
};

/// Someone reacting to a message.
pub struct Reacted {
    pub guild_id: GuildId,
    pub channel_id: ChannelId,
    pub message_id: MessageId,
    /// None when Discord didn't say.
    pub author_id: Option<UserId>,
    pub user_id: UserId,
    pub member: Option<Arc<Member>>,
    pub reaction: Reaction,
}

/// Everything about a reaction that does something.
struct Context {
    settings: Arc<GuildSettings>,
    channel: Arc<Channel>,
    message_id: MessageId,
    executor: Arc<Member>,
    target: Person,
    variables: Object,
}

impl Context {
    /// Describes it, with something more.
    fn with(&self, more: Object) -> Object {
        let mut variables = self.variables.clone();
        variables.extend(more);
        variables
    }
}

fn counts(purged: &Purged, requested: usize) -> Object {
    object!({
        "purge_requested": requested,
        "purge_deleted": purged.ids.len(),
        "purge_failed": purged.failed,
    })
}

impl App {
    /// Does what whoever reacted set up for that emoji, if anything.
    pub async fn run_quick_actions(self: &Arc<Self>, reacted: Reacted) -> Result<(), Failure> {
        let guild_id = reacted.guild_id;
        let me = self.cache.me().map(|me| me.user.id);
        if me == Some(reacted.user_id) {
            return Ok(());
        }
        let channel = self.cache.channel(guild_id, reacted.channel_id);
        let Some(channel) = channel.filter(|channel| channel.has_messages()) else {
            return Ok(());
        };
        let settings = self.settings.guild(guild_id).await?;
        let own = &settings.data.quick_actions;
        let works = |access| works_in(&self.cache, guild_id, &channel, access);
        let may_mute = own.mutes.enabled && works(&own.mutes.access);
        let may_purge = own.purges.enabled && works(&own.purges.access);
        if !may_mute && !may_purge {
            return Ok(());
        }
        // Most reactions do nothing, so this comes before finding the message's author.
        let presets = self.presets(guild_id, reacted.user_id).await?;
        let id = &reacted.reaction.id;
        let mut mutes = presets.mutes.iter().filter(|_| may_mute);
        let mut purges = presets.purges.iter().filter(|_| may_purge);
        let mute = mutes.find(|mute| mute.reaction == *id);
        let purge = purges.find(|purge| purge.reaction == *id);
        if mute.is_none() && purge.is_none() {
            return Ok(());
        }

        let author_id = match reacted.author_id {
            Some(id) => Some(id),
            None => {
                let message = self.messages.get(guild_id, reacted.message_id).await?;
                message.map(|message| message.author_id)
            }
        };
        let Some(author_id) = author_id.filter(|id| *id != reacted.user_id && Some(*id) != me)
        else {
            return Ok(());
        };
        let executor = match reacted.member {
            Some(member) => Some(member),
            None => {
                let member = self.discord.member(guild_id, reacted.user_id).await;
                member.unwrap_or_default()
            }
        };
        // Whoever left can still have messages deleted.
        let member = self.discord.member(guild_id, author_id).await;
        let target = match member.unwrap_or_default() {
            Some(member) => Some(Person::Member(member)),
            None => {
                let user = self.discord.user(author_id).await;
                user.unwrap_or_default().map(Person::User)
            }
        };
        let (Some(executor), Some(target)) = (executor, target) else {
            return Ok(());
        };

        let own = Person::Member(Arc::clone(&executor));
        let mut variables = self.describe("executor", guild_id, &own);
        variables.extend(self.describe("target", guild_id, &target));
        variables.extend(object!({
            "reaction": reacted.reaction.id,
            "reaction_display": reacted.reaction.shown,
            "channel_id": channel.id,
            "channel_name": channel.name.as_deref().unwrap_or("Unknown Channel"),
            "channel_mention": format!("<#{}>", channel.id),
        }));
        let context = Arc::new(Context {
            settings,
            channel,
            message_id: reacted.message_id,
            executor,
            target,
            variables,
        });
        let muted = async {
            let key = (QuickAction::Mute, guild_id, author_id);
            if let Some(mute) = mute
                && let Some(_working) = self.quick_actions.busy.start(key)
            {
                self.quick_mute(&context, mute).await?;
            }
            Ok::<_, Failure>(())
        };
        let purged = async {
            let key = (QuickAction::Purge, guild_id, author_id);
            if let Some(purge) = purge
                && let Some(_working) = self.quick_actions.busy.start(key)
            {
                self.quick_purge(&context, purge).await?;
            }
            Ok::<_, Failure>(())
        };
        let (muted, purged) = tokio::join!(muted, purged);
        for failure in [muted, purged].into_iter().filter_map(Result::err) {
            let operation = "A quick action failed unexpectedly.";
            self.report(&failure, operation, Place::member(guild_id, author_id));
        }
        Ok(())
    }

    async fn quick_mute(
        self: &Arc<Self>,
        context: &Arc<Context>,
        mute: &QuickMute,
    ) -> Result<(), Failure> {
        let (settings, executor) = (&context.settings, &context.executor);
        let guild_id = settings.id;
        let own = &settings.data.quick_actions.mutes;
        let refuse = async |key: &str, more: Object| {
            let (key, variables) = (format!("quick_mute.{key}"), context.with(more));
            let category = Category::QuickMuteResults;
            self.send_log(settings, category, &key, variables, &[])
                .await;
            Ok(())
        };
        if !may_use(&self.cache, guild_id, executor, &own.access) {
            return refuse("permission", Object::new()).await;
        }
        let Some(target) = context.target.member() else {
            return refuse("target_left", Object::new()).await;
        };
        if target.is_timed_out() {
            return refuse("already_muted", Object::new()).await;
        }
        let permissions = self.cache.permissions(guild_id, target);
        if permissions.contains(Permissions::ADMINISTRATOR) {
            return refuse("invalid_target", Object::new()).await;
        }
        if settings.is_immune(target, InfractionAction::Mute) {
            return refuse("immune", Object::new()).await;
        }
        if !self.cache.outranks(guild_id, executor, target) {
            return refuse("hierarchy", Object::new()).await;
        }
        if own.access.require_discord_permissions {
            let action = Delegated::Mute;
            let missing = self.missing_permission(settings, executor, action, None, false);
            if let Some(reason) = missing.await? {
                let more = object!({ "permission_reason": reason });
                return refuse("missing_discord_permission", more).await;
            }
        }
        let Ok(myself) = self.myself(guild_id).await else {
            return refuse("bot_permission", Object::new()).await;
        };
        let record = |operation: &str| {
            self.errors.record(Report {
                target_id: Some(target.id().cast()),
                ..Report::new(guild_id, Problem::MissingPermissions, operation)
            });
        };
        if !self.cache.outranks(guild_id, &myself, target) {
            record("Apply a quick mute: role hierarchy.");
            return refuse("bot_hierarchy", Object::new()).await;
        }
        let permissions = self.cache.permissions(guild_id, &myself);
        if !permissions.intersects(Permissions::MODERATE_MEMBERS | Permissions::ADMINISTRATOR) {
            record("Apply a quick mute: missing permissions.");
            return refuse("bot_permission", Object::new()).await;
        }

        let infraction = self
            .store_infraction(NewInfraction {
                guild_id,
                target_id: target.id(),
                executor_id: executor.id(),
                created_at: None,
                action: InfractionAction::Mute,
                reason: Some(&mute.reason),
                expires_at: until(mute.duration_ms as f64),
                flag: Some(InfractionFlag::Quick),
                threshold_key: None,
                threshold_basis: None,
                audit_log_id: None,
            })
            .await?;
        let reason = self.punishment_reason(settings, executor, &infraction);
        let applied = self.apply(&infraction, 0, reason.as_deref());
        if let Err(failure) = applied.await {
            let place = Place::member(guild_id, target.id());
            if let Err(failure) = self.delete_infractions(guild_id, &[infraction.id]).await {
                let operation = "Could not roll back a failed quick-mute infraction.";
                self.report(&failure, operation, place);
            }
            let reference = self.report(&failure, "Could not apply a quick mute.", place);
            return refuse("failed", object!({ "sentry_id": reference.to_string() })).await;
        }
        let actor = Actor::moderator(executor.id());
        self.audit.record(Event::punished(&infraction, actor));

        // The mute stands without its purge for someone who couldn't delete these messages.
        let mut requested = usize::try_from(mute.purge_amount).unwrap_or_default();
        if requested > 0 && own.access.require_discord_permissions {
            let (action, channel_id) = (Delegated::Delete, Some(context.channel.id));
            let missing = self.missing_permission(settings, executor, action, channel_id, false);
            if let Some(reason) = missing.await? {
                let variables = context.with(object!({ "permission_reason": reason }));
                let category = Category::QuickMuteResults;
                let key = "quick_purge.missing_discord_permission";
                self.send_log(settings, category, key, variables, &[]).await;
                requested = 0;
            }
        }
        requested = requested.min(usize::try_from(own.purge_limit).unwrap_or_default());
        let (purged, url) = self
            .purge_author(context, requested, PurgeCause::QuickMute)
            .await?;

        let mut evidence = Vec::new();
        if let Some(url) = url.clone().filter(|_| own.purge_evidence) {
            let link = [NewEvidence {
                kind: EvidenceKind::Link,
                content: url,
            }];
            let stored = self.store_evidence(&infraction, executor.id(), &link);
            match stored.await {
                Ok(stored) => evidence = stored,
                Err(failure) => {
                    let place = Place::member(guild_id, target.id());
                    let operation = "Add a quick mute's purge to its evidence.";
                    self.report(&failure, operation, place);
                }
            }
        }

        let mut done = counts(&purged, requested);
        done.extend(object!({ "transcript_url": url }));
        done.extend(infraction_variables(&infraction));
        done.extend(object!({ "duration": format_duration(mute.duration_ms as f64) }));
        self.log_quick_action(context, purged, "quick_mute.done", done);

        // Logged like any other mute, so it shows with the server's infractions.
        let (app, own) = (Arc::clone(self), Arc::clone(context));
        let punished = infraction.clone();
        self.follow_up(guild_id, target.id(), async move {
            let executor = Person::Member(Arc::clone(&own.executor));
            let mut variables = app.describe("executor", own.settings.id, &executor);
            variables.extend(app.describe("target", own.settings.id, &own.target));
            variables.extend(infraction_variables(&punished));
            variables.extend(evidence_variables("infraction_evidence", &evidence, 1));
            let key = "mute.user_notify";
            app.notify_punished(&own.settings, &punished, key, variables.clone(), None)
                .await;
            app.log_punishment(&own.settings, &punished, variables)
                .await;
        });
        let by = Person::Member(Arc::clone(executor));
        self.run_actions(settings, &infraction, &context.target, &by);
        let (own, target) = (Arc::clone(settings), context.target.clone());
        let thresholds = self.run_thresholds(own, target, infraction, false);
        self.tasks.spawn(thresholds);
        Ok(())
    }

    async fn quick_purge(
        self: &Arc<Self>,
        context: &Arc<Context>,
        purge: &QuickPurge,
    ) -> Result<(), Failure> {
        let (settings, executor) = (&context.settings, &context.executor);
        let (guild_id, channel_id) = (settings.id, context.channel.id);
        let own = &settings.data.quick_actions.purges;
        let answer = async |key: &str, more: Object| {
            let (key, variables) = (format!("quick_purge.{key}"), context.with(more));
            let category = Category::QuickPurgeResults;
            self.send_log(settings, category, &key, variables, &[])
                .await;
            Ok(())
        };
        if !may_use(&self.cache, guild_id, executor, &own.access) {
            return answer("permission", Object::new()).await;
        }
        if own.access.require_discord_permissions {
            let (action, place) = (Delegated::Delete, Some(channel_id));
            let missing = self.missing_permission(settings, executor, action, place, false);
            if let Some(reason) = missing.await? {
                let more = object!({ "permission_reason": reason });
                return answer("missing_discord_permission", more).await;
            }
        }
        let myself = self.myself(guild_id).await;
        let can_delete = myself.is_ok_and(|myself| {
            let permissions = self
                .cache
                .channel_permissions(guild_id, channel_id, &myself);
            permissions.is_some_and(|own| own.contains(Permissions::MANAGE_MESSAGES))
        });
        if !can_delete {
            return answer("bot_permission", Object::new()).await;
        }

        let requested = i64::from(purge.purge_amount).min(own.maximum);
        let requested = usize::try_from(requested).unwrap_or_default();
        let (purged, url) = self
            .purge_author(context, requested, PurgeCause::QuickPurge)
            .await?;
        let mut done = counts(&purged, requested);
        done.extend(object!({ "transcript_url": url }));
        if purged.ids.is_empty() {
            return answer("empty", done).await;
        }
        let key = if purged.failed > 0 {
            "quick_purge.failed"
        } else {
            "quick_purge.done"
        };
        self.log_quick_action(context, purged, key, done);
        Ok(())
    }

    /// Deletes the message that was reacted to and its author's latest others.
    ///
    /// # Returns
    ///
    /// What was deleted, and the link to its transcript if there is one.
    async fn purge_author(
        self: &Arc<Self>,
        context: &Context,
        count: usize,
        cause: PurgeCause,
    ) -> Result<(Purged, Option<String>), Failure> {
        if count == 0 {
            return Ok((Purged::default(), None));
        }
        let (settings, channel_id) = (&context.settings, context.channel.id);
        let (author_id, first) = (context.target.id(), Some(context.message_id));
        let (ids, messages) = self
            .latest_messages(settings, channel_id, author_id, first, count)
            .await?;
        let action = match cause {
            PurgeCause::QuickMute => "mute",
            _ => "purge",
        };
        let executor = &context.executor;
        let (name, id) = (&executor.user.username, executor.id());
        let purge = Purge {
            channel_id,
            ids,
            messages,
            reason: &format!("Quick {action} issued by {name} ({id})"),
            actor_id: id,
        };
        let purged = self.purge(settings, purge).await?;
        let url = self
            .record_purge(settings, channel_id, &purged, cause)
            .await;
        Ok((purged, url.unwrap_or_default()))
    }

    /// Says what a quick action did where the server wants its results, and logs it.
    fn log_quick_action(
        self: &Arc<Self>,
        context: &Arc<Context>,
        purged: Purged,
        key: &'static str,
        done: Object,
    ) {
        let (results, logs, log) = match key {
            "quick_mute.done" => (
                Category::QuickMuteResults,
                Category::QuickMutes,
                "logging.quick_mute_done",
            ),
            _ => (
                Category::QuickPurgeResults,
                Category::QuickPurges,
                "logging.quick_purge_done",
            ),
        };
        let (app, context) = (Arc::clone(self), Arc::clone(context));
        self.tasks.spawn(async move {
            let (settings, variables) = (&context.settings, context.with(done));
            let result = async {
                let files = app.purged_file(&context, purged, variables.clone()).await;
                app.send_log(settings, results, key, variables.clone(), &files)
                    .await;
            };
            let logged = app.send_log(settings, logs, log, variables.clone(), &[]);
            tokio::join!(result, logged);
        });
    }

    /// Writes the messages that were deleted into a file, newest first.
    async fn purged_file(
        &self,
        context: &Context,
        mut purged: Purged,
        mut variables: Object,
    ) -> Vec<File> {
        let (settings, target) = (&context.settings, context.target.user());
        if purged.messages.is_empty() {
            return Vec::new();
        }
        purged
            .messages
            .sort_by_key(|message| Reverse(message.created_at.as_millisecond()));
        let replied: Vec<_> = purged
            .messages
            .iter()
            .filter_map(|message| message.reference_id)
            .collect();
        // Without them, the file only leaves out what was replied to.
        let replied = self.messages.get_many(settings.id, &replied).await;
        let replied: HashMap<_, _> = replied
            .unwrap_or_default()
            .into_iter()
            .map(|message| (message.id, message))
            .collect();
        let name = |id: UserId| {
            if id == target.id {
                return target.username.to_string();
            }
            let user = self.cache.user(id);
            user.map_or_else(|| id.to_string(), |user| user.username.to_string())
        };
        let messages: Vec<_> = purged
            .messages
            .iter()
            .map(|message| {
                let original = message.reference_id.and_then(|id| replied.get(&id));
                json!({
                    "id": message.id,
                    "author_id": message.author_id,
                    "author_username": name(message.author_id),
                    "created_date": utc_date(message.created_at),
                    "content": content(message),
                    "reply_author_id": original.map(|original| original.author_id),
                    "reply_author_username": original.map(|original| name(original.author_id)),
                    "reply_content": original.map(content),
                })
            })
            .collect();
        variables.extend(object!({ "purged_messages": messages }));
        let file_name = format!("purged-messages-{}.txt", target.id);
        let operation = "Render the file of purged messages.";
        self.text_file(
            settings,
            "quick_purge.messages_file",
            variables,
            file_name,
            operation,
        )
    }
}
