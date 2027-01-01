//! Punishments and their records.

mod evidence;
mod evidence_files;
pub mod forms;
pub mod punish;
mod queries;

use std::{
    collections::{BTreeSet, HashMap},
    sync::Arc,
};

use diesel::Queryable;
use diesel_async::AsyncConnection;
use futures_util::future::join_all;
use jiff::{Timestamp, ToSpan};
use repaint_config::moderation::InfractionKind;
use repaint_database::tables::{InfractionAction, InfractionFlag, ModerationSource};
use repaint_responses::{Object, RenderedText};
use serde_json::{Value, json};

use crate::{
    app::App,
    commands,
    lib::{
        audit_log::{Actor, Event},
        cache::{Member, User},
        handling::{Failure, Place, Reply, page_rows},
        logging::names,
        settings::GuildSettings,
        utils::{GuildId, Lines, SavedId, UserId, created_at, shorten},
        variables::{iso, member_variables, object, person_variables, seconds},
    },
};
pub use evidence::{
    EVIDENCE_FLAG, Evidence, MessageEvidence, NewEvidence, evidence_option, evidence_variables,
    log_links,
};
pub use evidence_files::{EvidenceFiles, FILES_FLAG, NO_FILES_FLAG, file_option, sweep_files};
pub use forms::{
    CLEAR_BUTTONS, ClearRequest, MASS_FORM, MAX_CLEAR_COUNT, PUNISH_FORM, PendingClear,
    ask_for_list, open_form, punish_all, punish_from_form, punish_typed_list,
};
pub use punish::{
    Automatic, PURGE_FLAG, PURGE_PERMISSIONS, Punishment, PurgeRequest, dashboard_permission,
    timeout_until, until,
};
use queries::{Listed, Removal};
pub use queries::{NewInfraction, Order};

/// The longest reason an infraction can have.
pub const MAX_REASON_LENGTH: usize = 1_024;

/// The longest reason Discord's audit log takes.
pub const MAX_AUDIT_REASON_LENGTH: usize = 512;

/// A punishment, or the end of one.
#[derive(Clone, Debug, PartialEq, Queryable)]
pub struct Infraction {
    pub id: i32,
    /// The entry of Discord's audit log it was read from, if any.
    pub audit_log_id: Option<String>,
    #[diesel(deserialize_as = SavedId<twilight_model::id::marker::GuildMarker>)]
    pub guild_id: GuildId,
    #[diesel(deserialize_as = SavedId<twilight_model::id::marker::UserMarker>)]
    pub target_id: UserId,
    #[diesel(deserialize_as = SavedId<twilight_model::id::marker::UserMarker>)]
    pub executor_id: UserId,
    pub created_at: Timestamp,
    pub expires_at: Option<Timestamp>,
    pub action: InfractionAction,
    /// None when a moderator gave it.
    pub flag: Option<InfractionFlag>,
    pub reason: Option<String>,
    /// The threshold that gave it.
    pub threshold_key: Option<String>,
    pub threshold_basis: Option<Value>,
    pub log_message_url: Option<String>,
    /// The log in the server's other channels.
    pub log_copy_urls: Option<Vec<String>>,
}

/// A member, or a user who isn't in the server.
#[derive(Clone, Debug)]
pub enum Person {
    Member(Arc<Member>),
    User(Arc<User>),
}

impl Person {
    pub fn id(&self) -> UserId {
        self.user().id
    }

    pub fn user(&self) -> &Arc<User> {
        match self {
            Self::Member(member) => &member.user,
            Self::User(user) => user,
        }
    }

    pub fn member(&self) -> Option<&Arc<Member>> {
        match self {
            Self::Member(member) => Some(member),
            Self::User(_) => None,
        }
    }
}

/// Keeps what follows punishments in order.
#[derive(Default)]
pub struct Following {
    /// The messages about each member's punishments.
    messages: Lines<(GuildId, UserId)>,
    /// What servers set to happen after each member's punishments.
    actions: Lines<(GuildId, UserId)>,
    /// The files kept for each infraction.
    files: Lines<(GuildId, i32)>,
}

/// The option for an infraction's ID.
pub fn record_id_option(name: &str, description: &str, is_required: bool) -> Value {
    json!({
        "name": name,
        "type": 4,
        "min_value": 1,
        "max_value": i32::MAX,
        "description": description,
        "required": is_required,
    })
}

/// Gets how the settings name a punishment.
pub fn kind(action: InfractionAction) -> InfractionKind {
    match action {
        InfractionAction::Warn => InfractionKind::Warn,
        InfractionAction::Mute => InfractionKind::Mute,
        InfractionAction::Kick => InfractionKind::Kick,
        InfractionAction::Ban => InfractionKind::Ban,
        InfractionAction::Unmute => InfractionKind::Unmute,
        InfractionAction::Unban => InfractionKind::Unban,
    }
}

/// Gets how a punishment's messages are named, such as `mute` in `mute.done`.
fn key(action: InfractionAction) -> &'static str {
    match action {
        InfractionAction::Warn => "warn",
        InfractionAction::Mute => "mute",
        InfractionAction::Kick => "kick",
        InfractionAction::Ban => "ban",
        InfractionAction::Unmute => "unmute",
        InfractionAction::Unban => "unban",
    }
}

/// Gets the message that logs a punishment.
fn log_key(action: InfractionAction) -> String {
    format!("logging.{}_done", key(action))
}

/// Describes an infraction for messages.
pub fn infraction_variables(infraction: &Infraction) -> Object {
    let created = infraction.created_at;
    let expires = infraction.expires_at;
    let ends = expires.map(seconds);

    object!({
        "infraction_id": infraction.id,
        "infraction_audit_log_id": infraction.audit_log_id,
        "infraction_action": infraction.action.name(),
        "infraction_flag": infraction.flag.map(InfractionFlag::name),
        "infraction_is_quick": infraction.flag == Some(InfractionFlag::Quick),
        "infraction_is_native": infraction.flag == Some(InfractionFlag::Native),
        "infraction_is_automatic": infraction.flag == Some(InfractionFlag::Automatic),
        "infraction_reason": infraction.reason,
        "infraction_created_at": iso(created),
        "infraction_created_timestamp": seconds(created),
        "infraction_expires_at": expires.map(iso),
        "infraction_expires_timestamp": ends,
        "infraction_expires_in": ends.map(|ends| format!("<t:{ends}:R>")),
        "infraction_duration_ms": expires
            .map(|expires| expires.as_millisecond() - created.as_millisecond()),
        "infraction_is_permanent": expires.is_none(),
    })
}

impl GuildSettings {
    /// Whether a member has a role that keeps them from being punished.
    pub fn is_immune(&self, member: &Member, action: InfractionAction) -> bool {
        let immune = &self.data.infractions.immune_roles;
        let own = match action {
            InfractionAction::Warn => &immune.warn,
            InfractionAction::Mute => &immune.mute,
            InfractionAction::Kick => &immune.kick,
            InfractionAction::Ban => &immune.ban,
            InfractionAction::Unmute | InfractionAction::Unban => return false,
        };

        let mut roles = member.roles.iter();

        roles.any(|id| names(&immune.global, *id) || names(own, *id))
    }

    pub fn requires_reason(&self, action: InfractionAction) -> bool {
        let required = &self.data.infractions.enforce_reason_on;
        required.contains(&kind(action))
    }

    /// Gets how long a punishment lasts when a moderator doesn't say.
    pub fn default_expiration(&self, action: InfractionAction) -> Option<&str> {
        let defaults = &self.data.infractions.defaults;
        match action {
            InfractionAction::Warn => defaults.warning_expiration.as_deref(),
            InfractionAction::Mute => defaults.mute_expiration.as_deref(),
            InfractionAction::Ban => defaults.ban_expiration.as_deref(),
            _ => None,
        }
    }
}

impl App {
    /// Describes a member, or a user who isn't here, for messages.
    pub fn describe(&self, prefix: &str, guild_id: GuildId, person: &Person) -> Object {
        match person {
            Person::Member(member) => member_variables(prefix, &self.cache, guild_id, member),
            Person::User(user) => person_variables(prefix, user),
        }
    }

    /// Saves a punishment.
    pub async fn store_infraction(&self, new: NewInfraction<'_>) -> Result<Infraction, Failure> {
        let stored = queries::store(&self.database, new).await?;
        stored.ok_or_else(|| Failure::Other("nothing was saved".to_owned()))
    }

    /// Has a mute or ban end at a time.
    pub async fn schedule_end(
        &self,
        infraction: &Infraction,
        at: Timestamp,
    ) -> Result<(), Failure> {
        let mut connection = self.database.get().await?;
        Ok(queries::schedule_removal(&mut connection, infraction, at).await?)
    }

    /// Fills in the reason Discord's audit log shows, or none when the server left it empty.
    pub fn audit_reason(
        &self,
        settings: &GuildSettings,
        key: &str,
        variables: Object,
    ) -> Option<String> {
        const OPERATION: &str = "Render an audit log reason.";
        let place = Place {
            guild_id: Some(settings.id),
            response_key: Some(key),
            ..Place::default()
        };
        let mut rendered = settings.render_text(key, variables.clone());
        if let Ok(RenderedText::Invalid(_)) = rendered {
            self.report_message(settings.id, place, OPERATION);
            rendered = settings.render_text_default(key, variables);
        }

        match rendered {
            Ok(RenderedText::Ready(text)) => {
                let text = repaint_text::trim(&text);
                (!text.is_empty()).then(|| shorten(text, MAX_AUDIT_REASON_LENGTH))
            }
            Ok(_) => None,
            Err(error) => {
                self.report(&error.into(), OPERATION, place);
                None
            }
        }
    }

    /// Fills in what Discord's audit log says about a punishment.
    pub fn punishment_reason(
        &self,
        settings: &GuildSettings,
        executor: &Member,
        infraction: &Infraction,
    ) -> Option<String> {
        // Discord isn't told about warnings.
        if infraction.action == InfractionAction::Warn {
            return None;
        }

        let mut variables = infraction_variables(infraction);
        let executor = member_variables("executor", &self.cache, settings.id, executor);
        variables.extend(executor);
        let key = format!("audit_log.{}", key(infraction.action));

        self.audit_reason(settings, &key, variables)
    }
}

// Changing and deleting infractions, with the punishments they stand for.

/// What happened to a punishment whose infraction is undone.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Undone {
    Lifted,
    /// It's nothing that can be taken back, such as a kick.
    Unsupported,
    /// It already ended, or a newer one took its place.
    Replaced,
    /// The member left, and Discord can't lift the timeout of someone who isn't here.
    MemberLeft,
}

impl App {
    pub async fn infraction(
        &self,
        guild_id: GuildId,
        id: i32,
    ) -> Result<Option<Infraction>, Failure> {
        let mut connection = self.database.get().await?;
        Ok(queries::find(&mut connection, guild_id, id).await?)
    }

    /// Gets the last infraction a moderator gave.
    pub async fn latest_infraction_by(
        &self,
        guild_id: GuildId,
        executor_id: UserId,
    ) -> Result<Option<Infraction>, Failure> {
        let mut connection = self.database.get().await?;
        Ok(queries::latest_by(&mut connection, guild_id, executor_id).await?)
    }

    /// Gets an infraction, or the last one a moderator gave when they named none.
    pub async fn infraction_or_latest(
        &self,
        guild_id: GuildId,
        id: Option<i32>,
        executor_id: UserId,
    ) -> Result<Option<Infraction>, Failure> {
        match id {
            Some(id) => self.infraction(guild_id, id).await,
            None => self.latest_infraction_by(guild_id, executor_id).await,
        }
    }

    pub async fn count_infractions(
        &self,
        guild_id: GuildId,
        target_id: UserId,
    ) -> Result<i64, Failure> {
        let mut connection = self.database.get().await?;
        Ok(queries::count_of(&mut connection, guild_id, target_id).await?)
    }

    pub async fn infractions_of(
        &self,
        guild_id: GuildId,
        target_id: UserId,
        order: Order,
        limit: Option<i64>,
    ) -> Result<Vec<Infraction>, Failure> {
        let mut connection = self.database.get().await?;
        Ok(queries::list_of(&mut connection, guild_id, target_id, order, limit).await?)
    }

    /// Gets someone's latest infractions.
    ///
    /// # Arguments
    ///
    /// * `actions` - The only kinds to get. Every kind when it's empty.
    pub async fn latest_infractions_of(
        &self,
        guild_id: GuildId,
        target_id: UserId,
        actions: &[InfractionAction],
        includes_ended: bool,
        limit: i64,
    ) -> Result<Vec<Infraction>, Failure> {
        let mut connection = self.database.get().await?;
        let connection = &mut connection;
        let found = queries::latest_of(
            connection,
            guild_id,
            target_id,
            actions,
            includes_ended,
            limit,
        );

        Ok(found.await?)
    }

    pub async fn set_infraction_reason(
        &self,
        guild_id: GuildId,
        id: i32,
        reason: &str,
    ) -> Result<Option<Infraction>, Failure> {
        let mut connection = self.database.get().await?;
        Ok(queries::set_reason(&mut connection, guild_id, id, reason).await?)
    }

    /// Deletes infractions, and then the files that were only kept for them. The punishments
    /// stay.
    pub async fn delete_infractions(
        &self,
        guild_id: GuildId,
        ids: &[i32],
    ) -> Result<Vec<Infraction>, Failure> {
        if ids.is_empty() {
            return Ok(Vec::new());
        }

        let mut connection = self.database.get().await?;
        let deleted = queries::delete(&mut connection, guild_id, ids).await?;
        drop(connection);

        let ids = deleted.iter().map(|infraction| infraction.id).collect();
        self.settle_files(guild_id, ids);

        Ok(deleted)
    }

    /// Fills in what Discord's audit log says about a change: the moderator's own words, or else
    /// the server's.
    fn change_reason(
        &self,
        settings: &GuildSettings,
        infraction: &Infraction,
        executor: &Member,
        reason: Option<&str>,
        key: &str,
    ) -> Option<String> {
        if let Some(reason) = reason.filter(|reason| !reason.is_empty()) {
            return Some(shorten(reason, MAX_AUDIT_REASON_LENGTH));
        }
        let mut variables = infraction_variables(infraction);
        let executor = member_variables("executor", &self.cache, settings.id, executor);
        variables.extend(executor);
        self.audit_reason(settings, key, variables)
    }

    /// Changes when an infraction ends, with its mute's timeout.
    pub async fn set_infraction_expiration(
        &self,
        settings: &GuildSettings,
        infraction: &Infraction,
        expires_at: Option<Timestamp>,
        executor: &Member,
        reason: Option<&str>,
    ) -> Result<Infraction, Failure> {
        if let (InfractionAction::Mute, Some(at)) = (infraction.action, expires_at) {
            let key = "audit_log.mute_expiration";
            let reason = self.change_reason(settings, infraction, executor, reason, key);
            let changes = json!({ "communication_disabled_until": timeout_until(at) });
            let id = infraction.target_id;
            let changed = self
                .discord
                .edit_member(settings.id, id, &changes, reason.as_deref());
            changed.await?;
        }

        let mut connection = self.database.get().await?;
        Ok(queries::set_expiration(&mut connection, infraction, expires_at).await?)
    }

    /// Ends the mute or ban that an infraction stands for, if it's still the member's last one.
    pub async fn undo_punishment(
        &self,
        settings: &GuildSettings,
        infraction: &Infraction,
        executor: &Member,
        reason: Option<&str>,
    ) -> Result<Undone, Failure> {
        match infraction.action {
            InfractionAction::Warn => return Ok(Undone::Lifted),
            InfractionAction::Mute | InfractionAction::Ban => {}
            _ => return Ok(Undone::Unsupported),
        }

        let mut connection = self.database.get().await?;
        if !queries::is_current(&mut connection, infraction).await? {
            return Ok(Undone::Replaced);
        }
        drop(connection);

        let key = "audit_log.punishment_undone";
        let reason = self.change_reason(settings, infraction, executor, reason, key);
        let reason = reason.as_deref();
        let discord = &self.discord;
        let id = infraction.target_id;

        if infraction.action == InfractionAction::Mute {
            let member = discord.member(settings.id, id).await?;

            // Discord keeps a timeout for someone who left and joins again.
            let is_running = infraction
                .expires_at
                .is_some_and(|at| at > Timestamp::now());
            let Some(member) = member else {
                return Ok(if is_running {
                    Undone::MemberLeft
                } else {
                    Undone::Replaced
                });
            };
            if !member.is_timed_out() {
                return Ok(Undone::Replaced);
            }

            let changes = json!({ "communication_disabled_until": Value::Null });
            discord
                .edit_member(settings.id, id, &changes, reason)
                .await?;
        } else {
            if discord.ban(settings.id, id).await?.is_none() {
                return Ok(Undone::Replaced);
            }
            discord.remove_ban(settings.id, id, reason).await?;
            // Deleting an infraction keeps its scheduled end, so this has to cancel it.
            let mut connection = self.database.get().await?;
            let ended = InfractionAction::Ban;
            queries::delete_removals(&mut connection, settings.id, id, ended).await?;
        }

        Ok(Undone::Lifted)
    }

    /// Whether nothing newer replaced or ended a mute or ban.
    pub async fn is_current_punishment(&self, infraction: &Infraction) -> Result<bool, Failure> {
        let mut connection = self.database.get().await?;
        Ok(queries::is_current(&mut connection, infraction).await?)
    }

    /// Finds whose infraction it is and who gave it.
    pub async fn people_of(&self, infraction: &Infraction) -> Result<(Person, Person), Failure> {
        let find = async |id| {
            if let Some(member) = self.cache.member(infraction.guild_id, id) {
                return Ok(Person::Member(member));
            }
            self.known_user(id).await.map(Person::User)
        };

        let (target, executor) =
            tokio::join!(find(infraction.target_id), find(infraction.executor_id));
        Ok((target?, executor?))
    }
}

// Lists of a member's infractions.

/// How the IDs of the buttons that turn pages start.
pub const PAGE_BUTTONS: &str = "il:";

/// The most of a reason that a list shows.
const REASON_LENGTH: usize = 256;

/// How an infraction came to be.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Source {
    Manual,
    Automatic,
    Native,
    Quick,
}

impl Source {
    pub const ALL: [Self; 4] = [Self::Manual, Self::Automatic, Self::Native, Self::Quick];

    pub fn name(self) -> &'static str {
        self.flag().map_or("Manual", InfractionFlag::name)
    }

    /// Gets the flag its infractions have. A moderator's own have none.
    pub fn flag(self) -> Option<InfractionFlag> {
        match self {
            Self::Manual => None,
            Self::Automatic => Some(InfractionFlag::Automatic),
            Self::Native => Some(InfractionFlag::Native),
            Self::Quick => Some(InfractionFlag::Quick),
        }
    }

    pub fn parse(text: &str) -> Option<Self> {
        let mut all = Self::ALL.into_iter();
        all.find(|source| source.name().eq_ignore_ascii_case(text))
    }
}

/// Reads the name of a punishment.
pub fn parse_action(text: &str) -> Option<InfractionAction> {
    let mut all = InfractionAction::ALL.iter().copied();
    all.find(|action| action.name().eq_ignore_ascii_case(text))
}

/// Which infractions to list.
#[derive(Clone, Copy, Debug, Default)]
pub struct Filters {
    pub action: Option<InfractionAction>,
    pub source: Option<Source>,
    pub moderator_id: Option<UserId>,
}

impl App {
    /// Lists someone's infractions, newest first. Who may not see others' gets their own.
    ///
    /// # Arguments
    ///
    /// * `viewer` - Who asked, and the only one who can turn its pages.
    /// * `page` - The page, from 1. One that's too far gets the last.
    pub async fn list_infractions(
        &self,
        settings: &GuildSettings,
        target: Arc<User>,
        viewer: &Arc<Member>,
        filters: Filters,
        page: i64,
    ) -> Result<Reply, Failure> {
        let guild_id = settings.id;
        let can_inspect = self
            .may_use(settings, viewer, &commands::INSPECT_INFRACTION)
            .await?
            || (settings.data.is_command_on(commands::VIEW_INFRACTIONS.name)
                && self
                    .may_use(settings, viewer, &commands::VIEW_INFRACTIONS)
                    .await?);

        let target = if can_inspect {
            target
        } else {
            Arc::clone(&viewer.user)
        };

        let size = settings.data.infractions.list_page_size;
        let listed = Listed {
            guild_id,
            target_id: target.id,
            action: filters.action,
            flag: filters.source.map(Source::flag),
            executor_id: filters.moderator_id,
        };

        let mut connection = self.database.get().await?;
        let total = queries::count_listed(&mut connection, listed).await?;
        let pages = (total + size - 1).div_euclid(size).max(1);
        let page = page.clamp(1, pages);
        let found = if total == 0 {
            Vec::new()
        } else {
            let first = (page - 1) * size;
            queries::list_listed(&mut connection, listed, first, size).await?
        };
        drop(connection);

        let target_id = target.id;
        let target = self.person(guild_id, target).await;
        let mut variables = member_variables("executor", &self.cache, guild_id, viewer);
        variables.extend(self.describe("target", guild_id, &target));
        let executors = self
            .people(
                guild_id,
                found.iter().map(|infraction| infraction.executor_id),
            )
            .await?;

        let entries: Vec<_> = found
            .iter()
            .map(|infraction| {
                let executor = &executors[&infraction.executor_id];
                self.list_entry(infraction, executor)
            })
            .collect();

        variables.extend(object!({
            "executor_is_moderator": can_inspect,
            "infraction_list_page": page,
            "infraction_list_total_pages": pages,
            "infraction_list_total_results": total,
            "infraction_list_is_first_page": page == 1,
            "infraction_list_is_last_page": page == pages,
            "infraction_list_action_filter": filters.action.map(InfractionAction::name),
            "infraction_list_source_filter": filters.source.map(Source::name),
            "infraction_list_moderator_filter": filters.moderator_id,
            "infraction_list_entries": entries,
        }));
        if total == 0 {
            return settings.reply("list_infractions.empty", variables);
        }

        let reply = settings.reply("list_infractions.result", variables)?;
        let state = list_state([viewer.id(), target_id], filters);

        Ok(reply.with_rows(page_rows(PAGE_BUTTONS, &state, page, pages)))
    }

    /// Finds a user who has to exist.
    pub async fn known_user(&self, id: UserId) -> Result<Arc<User>, Failure> {
        let missing = || Failure::Other(format!("Discord knows no user {id}"));
        self.discord.user(id).await?.ok_or_else(missing)
    }

    /// Finds members and users, by their ID.
    pub async fn people(
        &self,
        guild_id: GuildId,
        ids: impl Iterator<Item = UserId>,
    ) -> Result<HashMap<UserId, Person>, Failure> {
        let ids: BTreeSet<_> = ids.collect();
        let found = join_all(ids.into_iter().map(async |id| {
            if let Ok(Some(member)) = self.discord.member(guild_id, id).await {
                return Ok((id, Person::Member(member)));
            }
            Ok((id, Person::User(self.known_user(id).await?)))
        }));
        found.await.into_iter().collect()
    }

    /// Describes an infraction in a list.
    pub fn list_entry(&self, infraction: &Infraction, executor: &Person) -> Object {
        let created = infraction.created_at;
        let expires = infraction.expires_at;
        let ends = expires.map(seconds);
        let action = infraction.action.name();
        let id = infraction.id;

        let reason = infraction.reason.as_deref();
        let shown = shorten(reason.unwrap_or("No reason provided."), REASON_LENGTH);
        let short = reason.filter(|reason| !reason.is_empty());
        let name = &executor.user().username;
        let is = |flag| infraction.flag == Some(flag);

        let mut entry = self.describe("executor", infraction.guild_id, executor);
        entry.extend(object!({
            "title": format!("{action} #{id}, by @{name} ({})", executor.id()),
            "value": format!("{shown} - <t:{}>", seconds(created)),
            "id": id,
            "audit_log_id": infraction.audit_log_id,
            "log_url": infraction.log_message_url,
            "log_urls": log_links(infraction),
            "action": action,
            "flag": infraction.flag.map(InfractionFlag::name),
            "source": infraction.flag.map_or("Manual", InfractionFlag::name),
            "reason": reason,
            "reason_truncated": short.map(|reason| shorten(reason, REASON_LENGTH)),
            "created_at": iso(created),
            "created_timestamp": seconds(created),
            "expires_at": expires.map(iso),
            "expires_timestamp": ends,
            "expires_in": ends.map(|ends| format!("<t:{ends}:R>")),
            "is_permanent": expires.is_none(),
            "duration_ms": expires
                .map(|expires| expires.as_millisecond() - created.as_millisecond()),
            "is_quick": is(InfractionFlag::Quick),
            "is_native": is(InfractionFlag::Native),
            "is_automatic": is(InfractionFlag::Automatic),
        }));

        entry
    }
}

/// Writes all it takes to make a list again, for its buttons.
fn list_state(ids: [UserId; 2], filters: Filters) -> String {
    let [viewer_id, target_id] = ids;
    let moderator = filters.moderator_id.map(|id| id.to_string());
    let moderator = moderator.as_deref().unwrap_or("*");
    let action = filters.action.map_or("*", InfractionAction::name);
    let source = filters.source.map_or("*", Source::name);
    format!("{viewer_id}:{target_id}:{moderator}:{action}:{source}")
}

// Punishments given in Discord itself or by other bots.

/// A punishment read from Discord's audit log.
pub struct Native {
    /// Its entry's ID.
    pub id: twilight_model::id::Id<twilight_model::id::marker::AuditLogEntryMarker>,
    pub action: InfractionAction,
    pub guild_id: GuildId,
    pub target_id: UserId,
    pub executor_id: UserId,
    pub expires_at: Option<Timestamp>,
    pub reason: Option<String>,
}

impl App {
    /// Records and logs a punishment that Repaint had no part in, if the server wants that.
    pub async fn record_native(self: &Arc<Self>, native: Native) -> Result<(), Failure> {
        let Native {
            action,
            guild_id,
            target_id,
            executor_id,
            ..
        } = native;

        let settings = self.settings.guild(guild_id).await?;
        if !settings.data.infractions.track_native_punishments {
            return Ok(());
        }

        if action == InfractionAction::Unban {
            let mut connection = self.database.get().await?;
            let ended = InfractionAction::Ban;
            queries::delete_removals(&mut connection, guild_id, target_id, ended).await?;
        }

        let executor = self.discord.user(executor_id).await.ok().flatten();
        let is_bot = executor.as_ref().map(|executor| executor.bot);
        let reason = native
            .reason
            .map(|reason| shorten(&reason, MAX_REASON_LENGTH));
        let new = NewInfraction {
            guild_id,
            target_id,
            executor_id,
            created_at: Timestamp::from_millisecond(created_at(native.id)).ok(),
            action,
            reason: reason.as_deref(),
            expires_at: native.expires_at,
            flag: Some(if is_bot == Some(true) {
                InfractionFlag::Automatic
            } else {
                InfractionFlag::Native
            }),
            threshold_key: None,
            threshold_basis: None,
            audit_log_id: Some(native.id.to_string()),
        };
        let Some(infraction) = queries::store(&self.database, new).await? else {
            return Ok(());
        };

        let actor = Actor {
            // Another bot's reason may name something its readers can't see.
            is_reason_hidden: is_bot != Some(false),
            source: Some(if is_bot == Some(true) {
                ModerationSource::Automatic
            } else {
                ModerationSource::Native
            }),
            ..Actor::moderator(executor_id)
        };

        self.audit.record(Event::punished(&infraction, actor));

        let target = self.discord.user(target_id).await.ok().flatten();
        let (Some(executor), Some(target)) = (executor, target) else {
            return Ok(());
        };

        let member = |id| self.cache.member(guild_id, id).map(Person::Member);
        let executor = member(executor_id).unwrap_or(Person::User(executor));
        let target = member(target_id).unwrap_or(Person::User(target));
        let mut variables = self.describe("executor", guild_id, &executor);
        variables.extend(self.describe("target", guild_id, &target));
        variables.extend(infraction_variables(&infraction));

        // Evidence comes later, through the evidence command.
        variables.extend(evidence_variables("infraction_evidence", &[], 1));
        self.run_actions(&settings, &infraction, &target, &executor);
        self.log_punishment(&settings, &infraction, variables).await;

        Ok(())
    }
}

// Ends mutes and temporary bans on time.

/// The most that are ended at once. The rest follow the next time.
const BATCH: i64 = 100;

enum Ended {
    Now,
    /// It ended some other way, so there's nothing to note.
    Before,
    Later,
}

/// Ends every mute and ban that's due.
pub async fn end_punishments(app: &Arc<App>) -> Result<(), Failure> {
    // shortcut: PostgreSQL gets every server in one list, split it up past about 65,000.
    let guilds: Vec<_> = app
        .cache
        .guild_ids()
        .iter()
        .map(ToString::to_string)
        .collect();
    if guilds.is_empty() {
        return Ok(());
    }

    let mut connection = app.database.get().await?;
    let due = queries::due_removals(&mut connection, &guilds, BATCH).await?;
    drop(connection);

    for removal in due {
        end(app, &removal).await?;
    }

    Ok(())
}

async fn end(app: &Arc<App>, removal: &Removal) -> Result<(), Failure> {
    let is_mute = removal.action == InfractionAction::Mute;
    let ended = if is_mute {
        end_mute(app, removal).await?
    } else {
        lift_ban(app, removal).await?
    };
    if matches!(ended, Ended::Later) {
        return Ok(());
    }

    let Some(myself) = app.cache.me().map(|me| Arc::clone(&me.user)) else {
        return Ok(());
    };

    let mut connection = app.database.get().await?;
    let noted = connection
        .transaction(async |connection| {
            let is_taken = queries::take_removal(connection, removal).await?;
            if !is_taken || matches!(ended, Ended::Before) {
                return Ok(None);
            }

            let end = NewInfraction {
                guild_id: removal.guild_id,
                target_id: removal.target_id,
                executor_id: myself.id,
                action: if is_mute {
                    InfractionAction::Unmute
                } else {
                    InfractionAction::Unban
                },
                reason: Some(if is_mute {
                    "Mute expired."
                } else {
                    "Temporary ban expired."
                }),
                expires_at: None,
                flag: Some(InfractionFlag::Automatic),
                created_at: None,
                threshold_key: None,
                threshold_basis: None,
                audit_log_id: None,
            };

            queries::store_in(connection, end).await
        })
        .await
        .map_err(|error: diesel::result::Error| Failure::from(error))?;
    drop(connection);

    if let Some(infraction) = noted {
        app.audit
            .record(Event::punished(&infraction, Actor::repaint()));
        if let Err(failure) = announce(app, &infraction, Person::User(myself)).await {
            let place = Place::member(removal.guild_id, removal.target_id);
            app.report(&failure, "Could not log an expired punishment.", place);
        }
    }

    Ok(())
}

async fn lift_ban(app: &App, removal: &Removal) -> Result<Ended, Failure> {
    let reason = Some("Temporary ban expired.");
    let lifted = app
        .discord
        .remove_ban(removal.guild_id, removal.target_id, reason);
    match lifted.await {
        Ok(()) => Ok(Ended::Now),
        Err(error) if error.is_not_found() => Ok(Ended::Before),
        Err(error) => {
            let place = Place::member(removal.guild_id, removal.target_id);
            let operation = "Failed to remove an expired temporary ban.";
            app.report(&error.into(), operation, place);
            // It's tried again after the bans that can be lifted now.
            delay(app, removal, Timestamp::now() + 1.hour()).await
        }
    }
}

/// Discord ends timeouts itself, so this only checks that it did.
async fn end_mute(app: &App, removal: &Removal) -> Result<Ended, Failure> {
    let mut connection = app.database.get().await?;
    let mute = queries::find(&mut connection, removal.guild_id, removal.infraction_id).await?;
    let is_current = match &mute {
        Some(mute) => queries::is_current(&mut connection, mute).await?,
        None => false,
    };
    drop(connection);

    if !is_current {
        return Ok(Ended::Before);
    }

    let found = app
        .discord
        .fresh_member(removal.guild_id, removal.target_id);

    match found.await {
        // Someone set a later end in Discord without Repaint seeing it, so it waits for that.
        Ok(Some(member)) if member.is_timed_out() => {
            let end = member.timeout_end().unwrap_or_else(Timestamp::now);
            delay(app, removal, end).await
        }
        // The timeout of someone who left ends all the same.
        Ok(_) => Ok(Ended::Now),
        Err(error) => {
            let place = Place::member(removal.guild_id, removal.target_id);
            app.report(&error.into(), "Could not check an expired mute.", place);
            delay(app, removal, Timestamp::now() + 1.hour()).await
        }
    }
}

async fn delay(app: &App, removal: &Removal, at: Timestamp) -> Result<Ended, Failure> {
    let mut connection = app.database.get().await?;
    queries::delay_removal(&mut connection, removal, at).await?;
    Ok(Ended::Later)
}

async fn announce(app: &Arc<App>, end: &Infraction, myself: Person) -> Result<(), Failure> {
    let settings = app.settings.guild(end.guild_id).await?;
    let member = match end.action {
        InfractionAction::Unmute => app.discord.member(end.guild_id, end.target_id).await,
        _ => Ok(None),
    };
    let target = match member {
        Ok(Some(member)) => Person::Member(member),
        _ => {
            let user = app.discord.user(end.target_id).await?;
            Person::User(user.ok_or_else(|| Failure::Other("the user is gone".to_owned()))?)
        }
    };

    let mut variables = app.describe("executor", end.guild_id, &myself);
    variables.extend(app.describe("target", end.guild_id, &target));
    variables.extend(infraction_variables(end));
    variables.extend(evidence_variables("infraction_evidence", &[], 1));

    let own = Arc::clone(app);
    let log = Arc::clone(&settings);
    let noted = end.clone();
    app.follow_up(end.guild_id, end.target_id, async move {
        own.log_punishment(&log, &noted, variables).await;
    });
    app.run_actions(&settings, end, &target, &myself);

    Ok(())
}
