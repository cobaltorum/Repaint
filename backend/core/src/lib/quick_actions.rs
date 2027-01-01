//! Reactions that moderators set up to mute whoever wrote a message, or delete their messages.

use std::{
    cmp::Reverse,
    collections::HashMap,
    sync::{Arc, LazyLock, Mutex, PoisonError},
    time::Duration,
};

use queries::{QuickMute, QuickPurge};
use regex_automata::meta::Regex;
use repaint_config::{
    MAX_MUTE_DURATION, MIN_MUTE_DURATION,
    moderation::{QuickActionAccess, ScopeKind},
    tiers::Limit,
};
use repaint_database::tables::{EvidenceKind, InfractionAction, InfractionFlag};
use repaint_responses::Object;
use repaint_text::{format_duration, length, parse_duration, trim};
use serde_json::json;
use tokio::time::Instant;
use twilight_model::guild::Permissions;

use crate::{
    app::App,
    lib::{
        audit_log::{Actor, Event},
        cache::{Cache, Channel, Emoji, Member},
        discord::File,
        error_log::{Problem, Report},
        handling::{Failure, Place, Reply},
        infractions::{
            Evidence, Infraction, MAX_REASON_LENGTH, NewEvidence, NewInfraction, Person,
            evidence_variables, infraction_variables, until,
        },
        logging::{Category, names},
        permissions::Delegated,
        purge::{Purge, PurgeCause, Purged},
        search::content,
        settings::GuildSettings,
        utils::{Busy, ChannelId, GuildId, MessageId, UserId, lock, shorten},
        variables::{member_variables, object, utc_date},
    },
};

/// How long what members set up is remembered.
const REMEMBERED: Duration = Duration::from_secs(5 * 60);

/// The most members it's remembered for.
const MAX_REMEMBERED: usize = 10_000;

/// What a reaction does.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum QuickAction {
    Mute,
    Purge,
}

/// What a member set up.
#[derive(Default)]
struct Presets {
    mutes: Vec<QuickMute>,
    purges: Vec<QuickPurge>,
}

type Remembered = (Arc<Presets>, Instant);

#[derive(Default)]
pub struct QuickActions {
    /// Every reaction asks for these, and most members have none.
    presets: Mutex<HashMap<(GuildId, UserId), Remembered>>,
    /// Whose messages are being acted on, so two reactions don't do the same.
    busy: Busy<(QuickAction, GuildId, UserId)>,
}

impl App {
    async fn presets(&self, guild_id: GuildId, user_id: UserId) -> Result<Arc<Presets>, Failure> {
        let key = (guild_id, user_id);
        let known = &self.quick_actions.presets;
        let now = Instant::now();
        {
            let known = lock(known);
            if let Some((presets, _)) = known.get(&key).filter(|(_, ends)| *ends > now) {
                return Ok(Arc::clone(presets));
            }
        }

        let presets = Arc::new(self.read_presets(guild_id, user_id).await?);
        let mut known = lock(known);
        if known.len() >= MAX_REMEMBERED {
            known.retain(|_, (_, ends)| *ends > now);
        }

        if known.len() >= MAX_REMEMBERED {
            known.clear();
        }

        known.insert(key, (Arc::clone(&presets), now + REMEMBERED));

        Ok(presets)
    }

    async fn read_presets(&self, guild_id: GuildId, user_id: UserId) -> Result<Presets, Failure> {
        let mut connection = self.database.get().await?;
        Ok(Presets {
            mutes: queries::mutes(&mut connection, guild_id, user_id).await?,
            purges: queries::purges(&mut connection, guild_id, user_id).await?,
        })
    }

    fn forget_presets(&self, guild_id: GuildId, user_id: UserId) {
        let known = self.quick_actions.presets.lock();
        let mut known = known.unwrap_or_else(PoisonError::into_inner);
        known.remove(&(guild_id, user_id));
    }
}

/// Whether a member may set up and use quick actions of a kind.
fn may_use(cache: &Cache, guild_id: GuildId, member: &Member, access: &QuickActionAccess) -> bool {
    let allowed = &access.allowed_roles;
    let permissions = cache.permissions(guild_id, member);
    // Everyone has the role with the server's own ID.
    permissions.contains(Permissions::ADMINISTRATOR)
        || names(allowed, guild_id)
        || member.roles.iter().any(|id| names(allowed, *id))
}

/// Whether quick actions of a kind work in a channel.
fn works_in(
    cache: &Cache,
    guild_id: GuildId,
    channel: &Channel,
    access: &QuickActionAccess,
) -> bool {
    // A thread also counts as its channel and that channel's category.
    let parent = channel.parent_id;
    let parents = parent.filter(|_| channel.is_thread());
    let category = parents.and_then(|id| cache.channel(guild_id, id)?.parent_id);
    let ids = [Some(channel.id), parent, category];
    let is_about = |id: &str| ids.iter().flatten().any(|own| id.parse() == Ok(*own));

    let scopes = &access.channel_scopes;
    let mut found = scopes.iter().filter(|scope| is_about(&scope.channel_id));
    if found.any(|scope| scope.r#type == ScopeKind::Exclude) {
        return false;
    }

    let mut included = scopes
        .iter()
        .filter(|scope| scope.r#type == ScopeKind::Include)
        .peekable();

    included.peek().is_none() || included.any(|scope| is_about(&scope.channel_id))
}

/// One emoji: a flag, a keycap, or a picture with its skin tones and whatever it's joined to.
static EMOJI: LazyLock<Regex> = LazyLock::new(|| {
    const PICTURE: &str = r"\p{Extended_Pictographic}(?:\x{FE0F}|\x{FE0E})?(?:\p{Emoji_Modifier})?";
    let pattern = format!(
        r"^(?:\p{{Regional_Indicator}}{{2}}|[#*0-9]\x{{FE0F}}?\x{{20E3}}|{PICTURE}(?:\x{{200D}}{PICTURE})*)$"
    );
    Regex::new(&pattern).expect("the pattern is written here")
});

/// An emoji that people react with.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Reaction {
    /// A server's own emoji has an ID, and the others are themselves.
    pub id: String,
    /// How messages show it.
    pub shown: String,
}

/// Writes a server's own emoji the way messages show it.
fn show(emoji: &Emoji) -> String {
    let start = if emoji.animated { "a" } else { "" };
    let name = emoji.name.as_deref().unwrap_or("_");
    format!("<{start}:{name}:{}>", emoji.id)
}

fn find(cache: &Cache, guild_id: GuildId, id: &str) -> Option<String> {
    let guild = cache.guild(guild_id)?;
    let mut emojis = guild.emojis.iter();
    emojis.find(|emoji| id.parse() == Ok(emoji.id)).map(show)
}

/// Reads the ID from an emoji such as `<:paint:123456789012345678>`.
fn custom_id(text: &str) -> Option<&str> {
    let inner = text.strip_prefix('<')?.strip_suffix('>')?;
    let inner = inner.strip_prefix('a').unwrap_or(inner);
    let (name, id) = inner.strip_prefix(':')?.split_once(':')?;
    let is_name = !name.is_empty()
        && name
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_');
    (is_name && is_id(id)).then_some(id)
}

fn is_id(text: &str) -> bool {
    (17..=20).contains(&text.len()) && text.bytes().all(|byte| byte.is_ascii_digit())
}

impl Reaction {
    /// Reads an emoji that someone typed. Of servers' own, only this one's work.
    pub fn read(cache: &Cache, guild_id: GuildId, text: &str) -> Option<Self> {
        let text = trim(text);
        if let Some(id) = custom_id(text) {
            return Some(Self {
                id: id.to_owned(),
                shown: find(cache, guild_id, id)?,
            });
        }

        EMOJI.is_match(text).then(|| Self {
            id: text.to_owned(),
            shown: text.to_owned(),
        })
    }

    /// Writes a saved emoji the way messages show it. The server may have deleted its own since.
    pub fn show(cache: &Cache, guild_id: GuildId, id: &str) -> String {
        if !is_id(id) {
            return id.to_owned();
        }
        find(cache, guild_id, id).unwrap_or_else(|| format!("Unknown emoji (`{id}`)"))
    }
}

// What a reaction does.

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
        let settings = &context.settings;
        let executor = &context.executor;
        let guild_id = settings.id;
        let own = &settings.data.quick_actions.mutes;

        let refuse = async |key: &str, more: Object| {
            let key = format!("quick_mute.{key}");
            let variables = context.with(more);
            let category = Category::QuickMuteResults;
            self.send_log(settings, category, &key, variables, &[])
                .await;
            Ok(())
        };
        let target = match self.check_quick_mute(context).await? {
            Ok(target) => target,
            Err((key, more)) => return refuse(key, more).await,
        };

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

        let requested = self.allowed_purge(context, mute).await?;
        let (purged, url) = self
            .purge_author(context, requested, PurgeCause::QuickMute)
            .await?;

        let mut evidence = Vec::new();
        if let Some(url) = url.clone().filter(|_| own.purge_evidence) {
            let link = [NewEvidence {
                kind: EvidenceKind::Link,
                content: url,
            }];
            let operation = "Add a quick mute's purge to its evidence.";
            evidence = self
                .try_store_evidence(&infraction, executor.id(), &link, operation)
                .await;
        }

        let mut done = counts(&purged, requested);
        done.extend(object!({ "transcript_url": url }));
        done.extend(infraction_variables(&infraction));
        done.extend(object!({ "duration": format_duration(mute.duration_ms as f64) }));
        self.log_quick_action(context, purged, "quick_mute.done", done);

        self.follow_up_quick_mute(context, &infraction, evidence);

        let by = Person::Member(Arc::clone(executor));
        self.run_actions(settings, &infraction, &context.target, &by);
        let own = Arc::clone(settings);
        let target = context.target.clone();
        let thresholds = self.run_thresholds(own, target, infraction, false);
        self.tasks.spawn(thresholds);

        Ok(())
    }

    /// Finds who a quick mute is for, or the message and variables that say why it's refused.
    async fn check_quick_mute<'a>(
        &self,
        context: &'a Context,
    ) -> Result<Result<&'a Arc<Member>, (&'static str, Object)>, Failure> {
        let settings = &context.settings;
        let executor = &context.executor;
        let guild_id = settings.id;
        let own = &settings.data.quick_actions.mutes;

        if !may_use(&self.cache, guild_id, executor, &own.access) {
            return Ok(Err(("permission", Object::new())));
        }
        let Some(target) = context.target.member() else {
            return Ok(Err(("target_left", Object::new())));
        };
        if target.is_timed_out() {
            return Ok(Err(("already_muted", Object::new())));
        }

        let permissions = self.cache.permissions(guild_id, target);
        if permissions.contains(Permissions::ADMINISTRATOR) {
            return Ok(Err(("invalid_target", Object::new())));
        }
        if settings.is_immune(target, InfractionAction::Mute) {
            return Ok(Err(("immune", Object::new())));
        }
        if !self.cache.outranks(guild_id, executor, target) {
            return Ok(Err(("hierarchy", Object::new())));
        }

        if own.access.require_discord_permissions {
            let action = Delegated::Mute;
            let missing = self.missing_permission(settings, executor, action, None, false);
            if let Some(reason) = missing.await? {
                let more = object!({ "permission_reason": reason });
                return Ok(Err(("missing_discord_permission", more)));
            }
        }

        let Ok(myself) = self.myself(guild_id).await else {
            return Ok(Err(("bot_permission", Object::new())));
        };

        let record = |operation: &str| {
            self.errors.record(Report {
                target_id: Some(target.id().cast()),
                ..Report::new(guild_id, Problem::MissingPermissions, operation)
            });
        };
        if !self.cache.outranks(guild_id, &myself, target) {
            record("Apply a quick mute: role hierarchy.");
            return Ok(Err(("bot_hierarchy", Object::new())));
        }

        let permissions = self.cache.permissions(guild_id, &myself);
        if !permissions.intersects(Permissions::MODERATE_MEMBERS | Permissions::ADMINISTRATOR) {
            record("Apply a quick mute: missing permissions.");
            return Ok(Err(("bot_permission", Object::new())));
        }

        Ok(Ok(target))
    }

    /// Counts the messages a quick mute may delete. It stands without its purge for someone who
    /// couldn't delete them.
    async fn allowed_purge(&self, context: &Context, mute: &QuickMute) -> Result<usize, Failure> {
        let settings = &context.settings;
        let limits = &settings.data.quick_actions.mutes;
        let executor = &context.executor;

        let requested = usize::try_from(mute.purge_amount).unwrap_or_default();
        if requested > 0 && limits.access.require_discord_permissions {
            let action = Delegated::Delete;
            let channel_id = Some(context.channel.id);
            let missing = self.missing_permission(settings, executor, action, channel_id, false);

            if let Some(reason) = missing.await? {
                let variables = context.with(object!({ "permission_reason": reason }));
                let category = Category::QuickMuteResults;
                let key = "quick_purge.missing_discord_permission";
                self.send_log(settings, category, key, variables, &[]).await;
                return Ok(0);
            }
        }

        Ok(requested.min(usize::try_from(limits.purge_limit).unwrap_or_default()))
    }

    /// Logs a quick mute like any other, so it shows with the server's infractions.
    fn follow_up_quick_mute(
        self: &Arc<Self>,
        context: &Arc<Context>,
        infraction: &Infraction,
        evidence: Vec<Evidence>,
    ) {
        let app = Arc::clone(self);
        let own = Arc::clone(context);
        let punished = infraction.clone();
        self.follow_up(infraction.guild_id, infraction.target_id, async move {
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
    }

    async fn quick_purge(
        self: &Arc<Self>,
        context: &Arc<Context>,
        purge: &QuickPurge,
    ) -> Result<(), Failure> {
        let settings = &context.settings;
        let executor = &context.executor;
        let guild_id = settings.id;
        let channel_id = context.channel.id;
        let own = &settings.data.quick_actions.purges;
        let answer = async |key: &str, more: Object| {
            let key = format!("quick_purge.{key}");
            let variables = context.with(more);
            let category = Category::QuickPurgeResults;
            self.send_log(settings, category, &key, variables, &[])
                .await;
            Ok(())
        };
        if !may_use(&self.cache, guild_id, executor, &own.access) {
            return answer("permission", Object::new()).await;
        }

        if own.access.require_discord_permissions {
            let action = Delegated::Delete;
            let place = Some(channel_id);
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

        let settings = &context.settings;
        let channel_id = context.channel.id;
        let author_id = context.target.id();
        let first = Some(context.message_id);
        let (ids, messages) = self
            .latest_messages(settings, channel_id, author_id, first, count)
            .await?;

        let action = match cause {
            PurgeCause::QuickMute => "mute",
            _ => "purge",
        };
        let executor = &context.executor;
        let name = &executor.user.username;
        let id = executor.id();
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

        let app = Arc::clone(self);
        let context = Arc::clone(context);
        self.tasks.spawn(async move {
            let settings = &context.settings;
            let variables = context.with(done);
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
        let settings = &context.settings;
        let target = context.target.user();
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
        let replied: HashMap<_, _> = self
            .messages
            .get_many(settings.id, &replied)
            .await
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

// Setting up quick actions.

/// The most messages that any server lets a quick action delete.
pub const MAX_PURGE: i64 = 500;

/// The most characters of a mute's reason that a list shows.
const SHOWN_REASON: usize = 256;

/// The most characters of a list.
const MAX_LIST: usize = 4_096;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Subcommand {
    Add,
    Remove,
    List,
    Clear,
}

impl Subcommand {
    pub fn read(name: &str) -> Option<Self> {
        match name {
            "add" => Some(Self::Add),
            "remove" => Some(Self::Remove),
            "list" => Some(Self::List),
            "clear" => Some(Self::Clear),
            _ => None,
        }
    }
}

/// What was filled in, as it was typed.
#[derive(Debug, Default)]
pub struct Input {
    pub reaction: Option<String>,
    pub duration: Option<String>,
    pub reason: Option<String>,
    pub purge_amount: Option<f64>,
}

impl QuickAction {
    /// What messages about one, and about several, are called.
    fn keys(self) -> (&'static str, &'static str) {
        match self {
            Self::Mute => ("mute", "mutes"),
            Self::Purge => ("purge", "purges"),
        }
    }
}

/// Reads how many messages to delete, or none when that's no number of messages.
fn whole(amount: f64, least: f64) -> Option<i32> {
    let is_whole = amount.fract() == 0.0 && (least..=f64::from(i32::MAX)).contains(&amount);
    is_whole.then_some(amount as i32)
}

impl App {
    /// Sets up, removes or lists a member's own quick actions.
    pub async fn manage_quick_actions(
        &self,
        settings: &GuildSettings,
        member: &Member,
        action: QuickAction,
        subcommand: Subcommand,
        input: Input,
    ) -> Result<Reply, Failure> {
        let guild_id = settings.id;
        let user_id = member.id();
        let own = &settings.data.quick_actions;
        let (is_on, access) = match action {
            QuickAction::Mute => (own.mutes.enabled, &own.mutes.access),
            QuickAction::Purge => (own.purges.enabled, &own.purges.access),
        };

        let (one, several) = action.keys();
        let answer = |start: &str, end: &str, variables: Object| {
            settings.reply(&format!("quick.{start}_{end}"), variables)
        };
        if !is_on {
            return answer(several, "unavailable", Object::new());
        }
        if !may_use(&self.cache, guild_id, member, access) {
            let variables = member_variables("executor", &self.cache, guild_id, member);
            return answer(several, "permission", variables);
        }

        match subcommand {
            Subcommand::List => return self.list_quick_actions(settings, member, action).await,
            Subcommand::Clear => {
                let count = self.remove_quick_actions(settings, member, action, None);
                return match count.await? {
                    0 => answer(several, "empty", Object::new()),
                    count => answer(several, "cleared", object!({ "action_count": count })),
                };
            }
            Subcommand::Add | Subcommand::Remove => {}
        }

        let reaction = input
            .reaction
            .as_deref()
            .and_then(|text| Reaction::read(&self.cache, guild_id, text));
        let Some(reaction) = reaction else {
            return settings.reply("quick.invalid_emoji", Object::new());
        };

        let mut variables = object!({
            "reaction": reaction.id,
            "reaction_display": reaction.shown,
        });
        if subcommand == Subcommand::Remove {
            let removed = self.remove_quick_actions(settings, member, action, Some(&reaction.id));
            let end = match removed.await? {
                0 => "missing",
                _ => "removed",
            };
            return answer(one, end, variables);
        }

        let presets = self.read_presets(guild_id, user_id).await?;
        let (count, exists) = match action {
            QuickAction::Mute => {
                let mut mutes = presets.mutes.iter();
                let exists = mutes.any(|mute| mute.reaction == reaction.id);
                (presets.mutes.len(), exists)
            }
            QuickAction::Purge => {
                let mut purges = presets.purges.iter();
                let exists = purges.any(|purge| purge.reaction == reaction.id);
                (presets.purges.len(), exists)
            }
        };
        if exists {
            return answer(one, "exists", variables);
        }

        let most = settings.clamp(Limit::QuickActionsPerMember, own.max_actions_per_user);
        if count as i64 >= most {
            let name = match action {
                QuickAction::Mute => "quick mutes",
                QuickAction::Purge => "quick purges",
            };
            let variables = object!({ "action_name": name, "maximum_actions": most });
            return settings.reply("quick.action_limit", variables);
        }

        match action {
            QuickAction::Mute => {
                let duration = input.duration.as_deref().and_then(parse_duration);
                let allowed = MIN_MUTE_DURATION as f64..=MAX_MUTE_DURATION as f64;
                let Some(duration) = duration.filter(|length| allowed.contains(length)) else {
                    return answer(one, "invalid_duration", Object::new());
                };

                let amount = whole(input.purge_amount.unwrap_or_default(), 0.0);
                let Some(purge_amount) = amount else {
                    return settings.reply("quick.purge_amount_invalid", Object::new());
                };

                let most = own.mutes.purge_limit;
                if i64::from(purge_amount) > most {
                    return answer(one, "purge_limit", object!({ "maximum_purge": most }));
                }

                let reason = input.reason.filter(|reason| !reason.is_empty());
                let Some(reason) = reason.filter(|reason| length(reason) <= MAX_REASON_LENGTH)
                else {
                    return answer(one, "reason_length", Object::new());
                };

                let new = QuickMute {
                    reaction: reaction.id,
                    duration_ms: duration as i64,
                    reason,
                    purge_amount,
                };

                let mut connection = self.database.get().await?;
                queries::add_mute(&mut connection, guild_id, user_id, &new).await?;
                variables.extend(object!({
                    "duration_ms": new.duration_ms,
                    "duration": format_duration(duration),
                    "reason": new.reason,
                    "purge_amount": purge_amount,
                }));
            }
            QuickAction::Purge => {
                let amount = input.purge_amount.and_then(|amount| whole(amount, 1.0));
                let Some(purge_amount) = amount else {
                    return settings.reply("quick.purge_amount_invalid", Object::new());
                };

                let most = own.purges.maximum;
                if i64::from(purge_amount) > most {
                    return answer(one, "limit", object!({ "maximum_purge": most }));
                }

                let new = QuickPurge {
                    reaction: reaction.id,
                    purge_amount,
                };

                let mut connection = self.database.get().await?;
                queries::add_purge(&mut connection, guild_id, user_id, &new).await?;
                variables.extend(object!({ "purge_amount": purge_amount }));
            }
        }

        self.forget_presets(guild_id, user_id);

        answer(one, "added", variables)
    }

    /// Removes one of a member's quick actions, or all of a kind, and gets how many there were.
    async fn remove_quick_actions(
        &self,
        settings: &GuildSettings,
        member: &Member,
        action: QuickAction,
        reaction: Option<&str>,
    ) -> Result<usize, Failure> {
        let guild_id = settings.id;
        let user_id = member.id();

        let mut connection = self.database.get().await?;
        let connection = &mut connection;
        let removed = match action {
            QuickAction::Mute => {
                queries::remove_mutes(connection, guild_id, user_id, reaction).await?
            }
            QuickAction::Purge => {
                queries::remove_purges(connection, guild_id, user_id, reaction).await?
            }
        };

        self.forget_presets(guild_id, user_id);

        Ok(removed)
    }

    async fn list_quick_actions(
        &self,
        settings: &GuildSettings,
        member: &Member,
        action: QuickAction,
    ) -> Result<Reply, Failure> {
        let presets = self.read_presets(settings.id, member.id()).await?;
        let show = |id: &str| Reaction::show(&self.cache, settings.id, id);
        let (lines, space): (Vec<_>, _) = match action {
            QuickAction::Mute => {
                let lines = presets.mutes.iter().map(|mute| {
                    let purge = match mute.purge_amount {
                        1.. => format!(" · purge {}", mute.purge_amount),
                        _ => String::new(),
                    };
                    let reason = shorten(&mute.reason.replace('`', "'"), SHOWN_REASON);
                    let duration = format_duration(mute.duration_ms as f64);
                    let reaction = show(&mute.reaction);
                    format!("{reaction} → **{duration}**{purge}\n└ {reason}")
                });

                (lines.collect(), "\n\n")
            }
            QuickAction::Purge => {
                let lines = presets.purges.iter().map(|purge| {
                    let reaction = show(&purge.reaction);
                    format!("{reaction} → **{} messages**", purge.purge_amount)
                });
                (lines.collect(), "\n")
            }
        };

        let (_, several) = action.keys();
        if lines.is_empty() {
            return settings.reply(&format!("quick.{several}_empty"), Object::new());
        }

        let variables = object!({
            "action_count": lines.len(),
            "actions": shorten(&lines.join(space), MAX_LIST),
        });

        settings.reply(&format!("quick.{several}_list"), variables)
    }
}

mod queries {
    use diesel::{ExpressionMethods, QueryDsl, QueryResult, Queryable};
    use diesel_async::{AsyncPgConnection, RunQueryDsl};
    use repaint_database::tables::{quick_mute, quick_purge};

    use crate::lib::utils::{GuildId, UserId};

    /// A reaction that mutes whoever wrote the message.
    #[derive(Clone, Debug, Queryable)]
    pub struct QuickMute {
        pub reaction: String,
        /// How long it lasts, in milliseconds.
        pub duration_ms: i64,
        pub reason: String,
        /// How many of their messages go too.
        pub purge_amount: i32,
    }

    /// A reaction that deletes the latest messages of whoever wrote the message.
    #[derive(Clone, Debug, Queryable)]
    pub struct QuickPurge {
        pub reaction: String,
        pub purge_amount: i32,
    }

    pub async fn mutes(
        connection: &mut AsyncPgConnection,
        guild_id: GuildId,
        user_id: UserId,
    ) -> QueryResult<Vec<QuickMute>> {
        quick_mute::table
            .filter(quick_mute::guild_id.eq(guild_id.to_string()))
            .filter(quick_mute::user_id.eq(user_id.to_string()))
            .order(quick_mute::reaction)
            .select((
                quick_mute::reaction,
                quick_mute::duration_ms,
                quick_mute::reason,
                quick_mute::purge_amount,
            ))
            .load(connection)
            .await
    }

    pub async fn purges(
        connection: &mut AsyncPgConnection,
        guild_id: GuildId,
        user_id: UserId,
    ) -> QueryResult<Vec<QuickPurge>> {
        quick_purge::table
            .filter(quick_purge::guild_id.eq(guild_id.to_string()))
            .filter(quick_purge::user_id.eq(user_id.to_string()))
            .order(quick_purge::reaction)
            .select((quick_purge::reaction, quick_purge::purge_amount))
            .load(connection)
            .await
    }

    pub async fn add_mute(
        connection: &mut AsyncPgConnection,
        guild_id: GuildId,
        user_id: UserId,
        new: &QuickMute,
    ) -> QueryResult<()> {
        diesel::insert_into(quick_mute::table)
            .values((
                quick_mute::guild_id.eq(guild_id.to_string()),
                quick_mute::user_id.eq(user_id.to_string()),
                quick_mute::reaction.eq(&new.reaction),
                quick_mute::duration_ms.eq(new.duration_ms),
                quick_mute::reason.eq(&new.reason),
                quick_mute::purge_amount.eq(new.purge_amount),
            ))
            .execute(connection)
            .await
            .map(drop)
    }

    pub async fn add_purge(
        connection: &mut AsyncPgConnection,
        guild_id: GuildId,
        user_id: UserId,
        new: &QuickPurge,
    ) -> QueryResult<()> {
        diesel::insert_into(quick_purge::table)
            .values((
                quick_purge::guild_id.eq(guild_id.to_string()),
                quick_purge::user_id.eq(user_id.to_string()),
                quick_purge::reaction.eq(&new.reaction),
                quick_purge::purge_amount.eq(new.purge_amount),
            ))
            .execute(connection)
            .await
            .map(drop)
    }

    /// Removes a member's quick mute, or all of them, and gets how many there were.
    pub async fn remove_mutes(
        connection: &mut AsyncPgConnection,
        guild_id: GuildId,
        user_id: UserId,
        reaction: Option<&str>,
    ) -> QueryResult<usize> {
        let own = diesel::delete(quick_mute::table)
            .filter(quick_mute::guild_id.eq(guild_id.to_string()))
            .filter(quick_mute::user_id.eq(user_id.to_string()));
        match reaction {
            Some(reaction) => {
                let own = own.filter(quick_mute::reaction.eq(reaction));
                own.execute(connection).await
            }
            None => own.execute(connection).await,
        }
    }

    /// Removes a member's quick purge, or all of them, and gets how many there were.
    pub async fn remove_purges(
        connection: &mut AsyncPgConnection,
        guild_id: GuildId,
        user_id: UserId,
        reaction: Option<&str>,
    ) -> QueryResult<usize> {
        let own = diesel::delete(quick_purge::table)
            .filter(quick_purge::guild_id.eq(guild_id.to_string()))
            .filter(quick_purge::user_id.eq(user_id.to_string()));
        match reaction {
            Some(reaction) => {
                let own = own.filter(quick_purge::reaction.eq(reaction));
                own.execute(connection).await
            }
            None => own.execute(connection).await,
        }
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn works_only_where_it_should() {
        let cache = Cache::new();
        let guild = json!({
            "id": "1", "name": "Paints", "owner_id": "5", "roles": [], "members": [],
            "channels": [
                { "id": "10", "type": 4, "name": "category" },
                { "id": "11", "type": 0, "name": "general", "parent_id": "10" },
                { "id": "12", "type": 0, "name": "other" },
            ],
            "threads": [{ "id": "13", "type": 11, "name": "thread", "parent_id": "11" }],
        });

        cache.apply("GUILD_CREATE", &guild.to_string()).unwrap();
        let works = |channel: &str, scopes: &[(&str, &str)]| {
            let scopes: Vec<_> = scopes
                .iter()
                .map(|(id, kind)| json!({ "channel_id": id, "type": kind }))
                .collect();
            let access = json!({
                "allowed_roles": [], "channel_scopes": scopes,
                "require_discord_permissions": false,
            });
            let access = serde_json::from_value(access).unwrap();
            let guild_id = "1".parse().unwrap();
            let channel = cache.channel(guild_id, channel.parse().unwrap()).unwrap();

            works_in(&cache, guild_id, &channel, &access)
        };

        assert!(works("13", &[]));
        assert!(works("13", &[("10", "Include")]));
        assert!(!works("12", &[("10", "Include")]));
        assert!(works("12", &[("10", "Exclude")]));
        assert!(!works("13", &[("10", "Include"), ("11", "Exclude")]));
    }

    #[test]
    fn reads_one_emoji() {
        let cache = Cache::new();
        let guild_id = "1".parse().unwrap();
        let id = "123456789012345678";
        let guild = json!({
            "id": "1", "name": "Paints", "owner_id": "5", "roles": [], "channels": [],
            "members": [], "emojis": [{ "id": id, "name": "paint", "animated": true }],
        });
        cache.apply("GUILD_CREATE", &guild.to_string()).unwrap();
        let read = |text: &str| Reaction::read(&cache, guild_id, text).map(|read| read.shown);
        for text in ["🔇", "🧹", "👍🏽", "👩‍🚀", "❤️", "🇩🇪", "1️⃣"] {
            assert_eq!(read(text).as_deref(), Some(text));
        }

        for text in ["", "a", "1", "🔇🔇", "🔇 a", "<:paint:223456789012345678>"] {
            assert_eq!(read(text), None, "{text}");
        }

        let shown = format!("<a:paint:{id}>");
        assert_eq!(read(&format!(" <:old_name:{id}> ")), Some(shown.clone()));
        assert_eq!(Reaction::show(&cache, guild_id, id), shown);
    }
}
