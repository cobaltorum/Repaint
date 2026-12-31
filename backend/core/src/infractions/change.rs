//! Changing and deleting infractions, with the punishments they stand for.

use jiff::Timestamp;
use repaint_database::tables::InfractionAction;
use serde_json::{Value, json};

use super::{
    Infraction, MAX_AUDIT_REASON_LENGTH, Order, Person, infraction_variables,
    punish::timeout_until, queries,
};
use crate::{
    app::App,
    cache::member::Member,
    handling::Failure,
    ids::{GuildId, UserId},
    settings::GuildSettings,
    text::shorten,
    variables::member_variables,
};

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
        let (discord, id) = (&self.discord, infraction.target_id);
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
