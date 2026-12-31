//! Punishments and their records.

mod after;
pub mod asked;
mod automatic;
mod change;
mod clear;
mod evidence;
mod form;
mod list;
mod mass;
mod native;
mod punish;
mod purge;
mod queries;
mod removals;
#[cfg(test)]
mod tests;

use std::sync::Arc;

use diesel::Queryable;
use jiff::Timestamp;
use repaint_config::infractions::InfractionKind;
use repaint_database::tables::{InfractionAction, InfractionFlag};
use repaint_responses::{Object, RenderedText};
use serde_json::{Value, json};

use crate::{
    app::App,
    cache::member::{Member, User},
    handling::{Failure, Place},
    ids::{GuildId, UserId},
    logging::names,
    order::Lines,
    settings::GuildSettings,
    sql::SavedId,
    text::shorten,
    variables::{iso, member_variables, object, person_variables, seconds},
};
pub use automatic::Automatic;
pub use change::Undone;
pub use clear::{
    BUTTONS as CLEAR_BUTTONS, ClearRequest, MAX_COUNT as MAX_CLEAR_COUNT, PendingClear,
};
pub use evidence::{
    EVIDENCE_FLAG, EvidenceFiles, FILES_FLAG, MessageEvidence, NO_FILES_FLAG, NewEvidence,
    evidence_option, evidence_variables, file_option, log_links, sweep_files,
};
pub use form::{FORM as PUNISH_FORM, open_form, punish_from_form};
pub use list::{BUTTONS as PAGE_BUTTONS, Filters, Source, parse_action};
pub use mass::{FORM as MASS_FORM, ask_for_list, punish_all, punish_typed_list};
pub use native::Native;
pub use punish::{Punishment, timeout_until, until};
pub use purge::{PURGE_FLAG, PURGE_PERMISSIONS, PurgeRequest};
pub use queries::{NewInfraction, Order};
pub use removals::end_punishments;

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
    let (created, expires) = (infraction.created_at, infraction.expires_at);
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
