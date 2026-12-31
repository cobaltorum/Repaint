//! Punishments given in Discord itself or by other bots.

use std::sync::Arc;

use jiff::Timestamp;
use repaint_database::tables::{InfractionAction, InfractionFlag, ModerationSource};

use super::{Person, evidence_variables, infraction_variables, queries, queries::NewInfraction};
use crate::{
    app::App,
    audit_log::{Actor, Event},
    handling::Failure,
    ids::{GuildId, UserId, created_at},
    text::shorten,
};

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
            .map(|reason| shorten(&reason, super::MAX_REASON_LENGTH));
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
