//! Follows up on Discord's own AutoMod rules.

use std::{sync::Arc, time::Duration};

use serde::Deserialize;

use super::{Context, Step, Subject};
use crate::{
    app::App,
    cache::fields::or_default,
    handling::Failure,
    ids::{ChannelId, GuildId, MessageId, UserId},
    infractions::Person,
    logging::message_url,
    settings::GuildSettings,
    text::cut,
    variables::object,
};

/// One of Discord's rules doing something about a message.
#[derive(Debug, Deserialize)]
pub struct Execution {
    pub guild_id: GuildId,
    pub rule_id: String,
    rule_trigger_type: i64,
    pub user_id: UserId,
    pub channel_id: Option<ChannelId>,
    /// None when Discord blocked the message.
    message_id: Option<MessageId>,
    alert_system_message_id: Option<MessageId>,
    #[serde(default, deserialize_with = "or_default")]
    content: String,
    matched_keyword: Option<String>,
    matched_content: Option<String>,
    action: Kind,
}

#[derive(Debug, Deserialize)]
struct Kind {
    #[serde(rename = "type")]
    kind: i64,
}

impl App {
    /// Does what a server wants done after one of Discord's rules.
    pub async fn follow_native_rule(
        self: &Arc<Self>,
        settings: &Arc<GuildSettings>,
        execution: &Execution,
    ) -> Result<(), Failure> {
        let own = &settings.data.automod;
        let mut rules = own.native_rules.iter();
        let rule = rules.find(|rule| rule.rule_id == execution.rule_id);
        let Some(rule) = rule.filter(|rule| {
            own.enabled && rule.enabled && rule.execution_action == execution.action.kind
        }) else {
            return Ok(());
        };
        let (guild_id, user_id) = (execution.guild_id, execution.user_id);
        let cooldown = Duration::from_millis(u64::try_from(rule.cooldown_ms).unwrap_or_default());
        let key = (guild_id, rule.rule_id.clone(), user_id);
        if !self.automod.native.claim(key, cooldown) {
            return Ok(());
        }

        // They may have left by now. A ban, and whatever isn't about their membership, still runs.
        let person = match self.discord.member(guild_id, user_id).await? {
            Some(member) => Person::Member(member),
            None => {
                let user = self.discord.user(user_id).await?;
                Person::User(user.ok_or_else(|| Failure::Other("nobody has that ID".to_owned()))?)
            }
        };
        if person.user().bot {
            return Ok(());
        }
        let (keyword, content) = (&execution.matched_keyword, &execution.matched_content);
        let matched = content.as_ref().or(keyword.as_ref());
        let url = execution.message_id.zip(execution.channel_id);
        let url = url.map(|(id, channel)| message_url(guild_id, channel, id));
        let variables = object!({
            "automod_rule_id": rule.rule_id,
            "automod_rule_name": rule.name,
            "automod_trigger_types": "Native",
            "automod_matches": matched.map(|text| cut(text, 1_000)).unwrap_or_default(),
            "automod_native_trigger_type": execution.rule_trigger_type,
            "automod_native_alert_message_id": execution.alert_system_message_id,
            "automod_native_action": execution.action.kind,
            "automod_matched_keyword": keyword,
            "automod_matched_content": content,
            "automod_name": null,
            "message_id": execution.message_id,
            "message_channel_id": execution.channel_id,
            "message_content": cut(&execution.content, 1_000),
            "message_url": url,
            "message_attachment_count": null,
            "message_mention_count": null,
        });
        let context = Context {
            settings,
            rule_id: &rule.rule_id,
            rule_name: &rule.name,
            channel_id: execution.channel_id,
            message_id: execution.message_id,
            variables,
            operation: "Could not execute a native automod follow-up action.",
        };
        let steps = rule.actions.iter().map(Step::from);
        self.run_steps(&context, &mut Subject::known(person), steps)
            .await;
        Ok(())
    }
}
