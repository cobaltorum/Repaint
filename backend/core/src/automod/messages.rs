//! Checks messages.

use std::{
    sync::Arc,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use repaint_automod::{AutomodError, AutomodInspection, AutomodMessageInput};
use repaint_service::error;
use twilight_model::guild::Permissions;

use super::{Context, Match, Step, Subject, rules::MessageRules, start, summary};
use crate::{
    app::App,
    error_log::{Problem, Report},
    handling::IncomingMessage,
    infractions::Person,
    settings::GuildSettings,
    variables::object,
};

/// How often the same problem is put in a server's error log.
const PROBLEM_EVERY: Duration = Duration::from_secs(30);

impl App {
    /// Checks a message against its server's rules, and does what they say.
    ///
    /// # Returns
    ///
    /// Whether nothing else should be done with the message.
    pub async fn check_message(
        self: &Arc<Self>,
        settings: &Arc<GuildSettings>,
        message: &IncomingMessage,
        is_edit: bool,
    ) -> bool {
        let (rules, inspection) = match self.inspect(settings, message, is_edit).await {
            Ok(Some(inspected)) => inspected,
            Ok(None) => return false,
            // It's let through, since that's better than losing every message.
            Err(error) => {
                let problem = match error {
                    AutomodError::Invalid(_) => Problem::AutomodConfiguration,
                    AutomodError::Overloaded(_) => Problem::AutomodCapacity,
                    AutomodError::Failed(_) => {
                        // The next message compiles them again.
                        settings.automod.forget_messages();
                        if self.automod.failures.claim((), PROBLEM_EVERY) {
                            error!("Automod let a message through: {error}");
                        }
                        return false;
                    }
                };
                self.report_inspection(message, problem, None);
                return false;
            }
        };
        let rule_at = |index: u32| {
            let engine_rule = rules.rules.get(index as usize)?;
            Some((engine_rule, &settings.data.automod.rules[engine_rule.index]))
        };
        for (_, rule) in inspection
            .limited_rule_indexes
            .iter()
            .filter_map(|index| rule_at(*index))
        {
            self.report_inspection(message, Problem::AutomodWorkLimit, Some(&rule.id));
        }

        let mut is_blocked = false;
        let mut subject = Subject {
            person: match &message.member {
                Some(member) => Person::Member(Arc::clone(member)),
                None => Person::User(Arc::clone(&message.author)),
            },
            is_looked_up: message.member.is_some(),
            is_deleted: false,
        };
        for found in inspection.matches {
            let Some((engine_rule, rule)) = rule_at(found.rule_index) else {
                continue;
            };
            let triggers = found.trigger_indexes.iter().zip(found.trigger_values);
            let matches: Vec<_> = triggers
                .filter_map(|(index, value)| {
                    let kind = engine_rule.triggers.get(*index as usize)?.clone();
                    Some(Match { kind, value })
                })
                .collect();
            let steps = rule.actions.iter().map(Step::from);
            is_blocked |= steps
                .clone()
                .any(|step| matches!(step, Step::Delete) || step.removes());
            let mut variables = object!({
                "automod_rule_id": rule.id,
                "automod_rule_name": rule.name,
                "automod_native_trigger_type": null,
                "automod_native_alert_message_id": null,
                "automod_native_action": null,
                "automod_matched_keyword": null,
                "automod_matched_content": null,
                "automod_name": null,
                "message_id": message.id,
                "message_channel_id": message.channel_id,
                "message_content": start(&message.full_text()),
                "message_url": message.url(),
                "message_attachment_count": message.all_attachments().count(),
                "message_mention_count": message.mentions().len() + message.mentioned_roles().len(),
            });
            variables.extend(summary(&matches));
            let context = Context {
                settings,
                rule_id: &rule.id,
                rule_name: &rule.name,
                channel_id: Some(message.channel_id),
                message_id: Some(message.id),
                variables,
                operation: "Could not execute an automod action.",
            };
            self.run_steps(&context, &mut subject, steps).await;
        }
        is_blocked
    }

    async fn inspect(
        &self,
        settings: &GuildSettings,
        message: &IncomingMessage,
        is_edit: bool,
    ) -> Result<Option<(Arc<MessageRules>, AutomodInspection)>, AutomodError> {
        let rules = settings.automod.messages(settings, &self.automod.threads)?;
        let Some(engine) = &rules.engine else {
            return Ok(None);
        };
        let (guild_id, member) = (settings.id, message.member.as_deref());
        let channel = self.cache.channel(guild_id, message.channel_id);
        let parent_id = channel.and_then(|channel| channel.parent_id);
        let is_administrator = member.is_some_and(|member| {
            let permissions = self.cache.permissions(guild_id, member);
            permissions.contains(Permissions::ADMINISTRATOR)
        });
        let roles = member.map(|member| &*member.roles).unwrap_or_default();
        let count = |count: usize| u32::try_from(count).unwrap_or(u32::MAX);
        let now = SystemTime::now().duration_since(UNIX_EPOCH);
        let inspection = engine.inspect(AutomodMessageInput {
            content: message.full_text().into_owned(),
            author_id: message.author.id.to_string(),
            guild_id: guild_id.to_string(),
            channel_id: message.channel_id.to_string(),
            parent_channel_id: parent_id.map(|id| id.to_string()),
            role_ids: roles.iter().map(ToString::to_string).collect(),
            administrator: is_administrator,
            author_bot: message.author.bot,
            webhook: message.webhook_id.is_some(),
            mention_count: count(message.mentions().len()),
            role_mention_count: count(message.mentioned_roles().len()),
            mention_everyone: message.mention_everyone,
            attachment_count: count(message.all_attachments().count()),
            embed_count: count(message.embed_count()),
            timestamp: now.unwrap_or_default().as_millis() as f64,
            is_edit,
        })?;
        let inspection = inspection.await?;
        Ok(Some((rules, inspection)))
    }

    fn report_inspection(
        &self,
        message: &IncomingMessage,
        problem: Problem,
        rule_id: Option<&str>,
    ) {
        let guild_id = message.guild_id;
        let key = (guild_id, problem, rule_id.map(str::to_owned));
        if self.automod.problems.claim(key, PROBLEM_EVERY) {
            let operation = "Inspect a message against automod.";
            self.errors.record(Report {
                channel_id: Some(message.channel_id),
                rule_id,
                ..Report::new(guild_id, problem, operation)
            });
        }
    }
}
