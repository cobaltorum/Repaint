//! Checks new members before they settle in.

use std::sync::Arc;

use jiff::Timestamp;
use repaint_config::{
    detection::RiskCheck, dictionaries::Holds, moderation::ScreeningAction, read_dictionaries,
};
use repaint_database::tables::{AuditActorType, InfractionAction};
use repaint_service::error;
use repaint_text::{MatchOptions, PatternSet, format_duration};
use serde_json::json;

use crate::{
    app::App,
    lib::{
        audit_log::Actor,
        cache::Member,
        handling::{Failure, Place},
        infractions::{Automatic, Person},
        logging::Category,
        names::is_blocked,
        settings::GuildSettings,
        utils::created_at,
        variables::{member_variables, object},
    },
};

impl App {
    /// Checks a new member, and acts on one who fails.
    ///
    /// # Returns
    ///
    /// Whether they were to be removed.
    pub async fn screen_join(
        self: &Arc<Self>,
        settings: &Arc<GuildSettings>,
        member: &Arc<Member>,
    ) -> bool {
        let own = &settings.data.join_protection;
        if member.user.bot || !own.screen_joins {
            return false;
        }
        let Some(reason) = failed_check(settings, member) else {
            return false;
        };

        // A risk signal too, where the server wants one. Nothing waits for it.
        let evidence = json!({ "why": "screening" });
        self.member_caught(settings, RiskCheck::JoinScreen, member.id(), evidence);
        let action = own.screening_action;
        let label = match action {
            ScreeningAction::None => "None",
            ScreeningAction::AddRoles => "Add Roles",
            ScreeningAction::Kick => "Kick",
            ScreeningAction::Ban => "Ban",
        };

        if let Err(failure) = self.act_on_join(settings, member, &reason).await {
            let place = Place {
                command: Some(label),
                ..Place::member(settings.id, member.id())
            };
            let operation = "Could not apply a join protection action.";
            self.report(&failure, operation, place);
        }

        let mut variables = member_variables("target", &self.cache, settings.id, member);
        variables.extend(object!({ "join_action": label, "screening_reason": reason }));
        let category = Category::JoinProtection;
        let key = "logging.join_screened";
        self.send_log(settings, category, key, variables, &[]).await;

        matches!(action, ScreeningAction::Kick | ScreeningAction::Ban)
    }

    async fn act_on_join(
        self: &Arc<Self>,
        settings: &Arc<GuildSettings>,
        member: &Arc<Member>,
        reason: &str,
    ) -> Result<(), Failure> {
        let own = &settings.data.join_protection;
        let action = match own.screening_action {
            ScreeningAction::None => return Ok(()),
            ScreeningAction::AddRoles => {
                for id in own.screening_roles.iter().filter_map(|id| id.parse().ok()) {
                    let added = self.discord.add_role(settings.id, member.id(), id, reason);
                    added.await?;
                }
                return Ok(());
            }
            ScreeningAction::Kick => InfractionAction::Kick,
            ScreeningAction::Ban => InfractionAction::Ban,
        };

        let punishment = Automatic {
            target: Person::Member(Arc::clone(member)),
            action,
            reason,
            expires_at: None,
            actor: Actor::of(AuditActorType::JoinProtection),
            delete_message_seconds: 0,
            is_notified: None,
            runs_actions: true,
            is_automod: false,
            threshold: None,
        };

        self.punish_automatically(settings, punishment).await?;

        Ok(())
    }
}

/// Finds what's wrong with a new member's account.
fn failed_check(settings: &GuildSettings, member: &Member) -> Option<String> {
    let own = &settings.data.join_protection;
    let user = &member.user;
    if let Some(youngest) = own.minimum_account_age_ms
        && Timestamp::now().as_millisecond() - created_at(user.id) < youngest
    {
        let youngest = format_duration(youngest as f64);
        return Some(format!("The account is younger than {youngest}."));
    }
    if own.require_avatar && user.avatar.is_none() {
        return Some("The account has no profile picture.".to_owned());
    }

    let patterns = settings.automod.blocked_names.get_or_init(|| {
        let ids = &own.blocked_username_pattern_dictionaries;
        let entries = read_dictionaries(&settings.data.dictionaries, ids, Holds::Patterns).entries;
        if entries.is_empty() {
            return None;
        }

        let entries: Vec<_> = entries.into_iter().map(str::to_owned).collect();
        let options = MatchOptions {
            case_insensitive: true,
            ..MatchOptions::default()
        };
        let patterns = PatternSet::any(&entries, options);
        let id = settings.id;

        patterns
            .inspect_err(|error| error!("Server {id}'s blocked names can't be used: {error}."))
            .ok()
    });

    let patterns = patterns.as_ref()?;
    let mut names = [Some(&user.username), user.global_name.as_ref()]
        .into_iter()
        .flatten();

    names
        .any(|name| is_blocked(name, patterns, &own.disguises))
        .then(|| "The account's name matches a blocked pattern.".to_owned())
}
