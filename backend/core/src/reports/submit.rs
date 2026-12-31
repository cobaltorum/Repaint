//! Reporting a message.

use std::{
    collections::HashMap,
    sync::{Arc, Mutex, MutexGuard, PoisonError},
    time::Duration,
};

use jiff::Timestamp;
use repaint_config::tiers::Limit;
use repaint_responses::Object;
use repaint_text::{length, parse_duration, trim};
use serde_json::json;
use tokio::time::Instant;

use super::{
    are_on,
    queries::{self, NewReference, NewReport, ReferenceMessage, Stored},
    refuse_when_off,
};
use crate::{
    app::App,
    cache::member::Member,
    discord::ReceivedMessage,
    handling::{Failure, Interaction, Reply},
    ids::{GuildId, MessageId, UserId},
    infractions::{MAX_REASON_LENGTH, until},
    logging::names,
    messages::Message,
    settings::GuildSettings,
    variables::{object, user_variables},
};

/// How the ID of the form that asks for a reason starts. The message follows.
pub const REPORT_FORM: &str = "message-report-submit:";

/// How long a form can be filled in.
const DRAFT_LIFETIME: Duration = Duration::from_secs(15 * 60);

/// The most forms that are remembered.
const MAX_DRAFTS: usize = 5_000;

/// How long a ban from a report can take to arrive.
const BAN_LIFETIME: Duration = Duration::from_secs(60);

/// The kinds of messages that people write: ordinary ones and replies.
const WRITTEN: [u8; 2] = [0, 19];

/// What's written for a message without text.
const NO_CONTENT: &str = "Unknown message content.";

type DraftKey = (GuildId, UserId, MessageId);

/// What's remembered about reports.
#[derive(Default)]
pub struct Reports {
    /// The messages that forms are open for, by who reports them.
    drafts: Mutex<HashMap<DraftKey, (Arc<ReceivedMessage>, Instant)>>,
    /// The reports that bans came from. They stay open for whoever reviews them.
    kept: Mutex<HashMap<(GuildId, UserId), (i32, Instant)>>,
}

impl Reports {
    fn draft(&self, key: DraftKey, message: &ReceivedMessage) {
        let mut drafts = lock(&self.drafts);
        let now = Instant::now();
        drafts.retain(|_, (_, ends)| *ends > now);
        if drafts.len() >= MAX_DRAFTS {
            let oldest = drafts.iter().min_by_key(|(_, (_, ends))| *ends);
            if let Some(oldest) = oldest.map(|(key, _)| *key) {
                drafts.remove(&oldest);
            }
        }
        drafts.insert(key, (Arc::new(message.clone()), now + DRAFT_LIFETIME));
    }

    fn take_draft(&self, key: DraftKey) -> Option<Arc<ReceivedMessage>> {
        let (message, ends) = lock(&self.drafts).remove(&key)?;
        (ends > Instant::now()).then_some(message)
    }

    /// Keeps a report open when its author is banned within a minute.
    pub(super) fn keep(&self, guild_id: GuildId, author_id: UserId, id: i32) {
        let mut kept = lock(&self.kept);
        let now = Instant::now();
        kept.retain(|_, (_, ends)| *ends > now);
        kept.insert((guild_id, author_id), (id, now + BAN_LIFETIME));
    }

    /// Gets the report that a ban came from, and forgets it.
    pub(super) fn take_kept(&self, guild_id: GuildId, author_id: UserId) -> Option<i32> {
        let (id, ends) = lock(&self.kept).remove(&(guild_id, author_id))?;
        (ends > Instant::now()).then_some(id)
    }
}

fn lock<Value>(map: &Mutex<Value>) -> MutexGuard<'_, Value> {
    map.lock().unwrap_or_else(PoisonError::into_inner)
}

/// Says who reports and whose message it is.
fn people(reporter: &Member, message: &ReceivedMessage) -> Object {
    let mut variables = user_variables("requester", &reporter.user);
    variables.extend(user_variables("target", &message.author));
    variables
}

impl App {
    /// Reports the message a menu was opened on, or asks for a reason first.
    pub async fn start_report(
        &self,
        interaction: &Interaction,
        settings: &GuildSettings,
    ) -> Result<Reply, Failure> {
        if let Some(refusal) = refuse_when_off(settings, interaction.user())? {
            return Ok(refusal);
        }
        let (reporter, own) = (&interaction.member, &settings.data.message_reports);
        let Some(message) = interaction.target_message() else {
            let variables = user_variables("requester", interaction.user());
            return settings.reply("message_report.invalid_message", variables);
        };
        if !own.enforce_report_reason {
            self.discord.defer_reply(interaction, true).await?;
            let reason = own.default_reason.as_deref();
            return self
                .submit_report(settings, reporter, message, reason)
                .await;
        }

        if let Some(refusal) = self.refuse_report(settings, reporter, message).await? {
            return Ok(refusal);
        }
        let mut connection = self.database.get().await?;
        let existing = queries::pending_about(&mut connection, settings.id, message.id).await?;
        drop(connection);
        if let Some(existing) = existing.filter(|existing| existing.is_reported_by(reporter.id())) {
            let mut variables = people(reporter, message);
            variables.extend(existing.variables(None, 0));
            return settings.reply("message_report.already_reported", variables);
        }

        let key = (settings.id, reporter.id(), message.id);
        self.reports.draft(key, message);
        let mut field = json!({
            "type": 4,
            "custom_id": "reason",
            "style": 2,
            "required": true,
            "min_length": 1,
            "max_length": MAX_REASON_LENGTH,
        });
        if let Some(placeholder) = &own.reason_modal.placeholder {
            field["placeholder"] = placeholder.as_str().into();
        }
        let form = json!({
            "custom_id": format!("{REPORT_FORM}{}", message.id),
            "title": own.reason_modal.title,
            "components": [{
                "type": 18,
                "label": own.reason_modal.label,
                "component": field,
            }],
        });
        self.discord.show_modal(interaction, &form).await?;
        Ok(Reply::none())
    }

    /// Reports a message with the reason from its form.
    pub async fn finish_report(
        &self,
        interaction: &Interaction,
        settings: &GuildSettings,
    ) -> Result<Reply, Failure> {
        if let Some(refusal) = refuse_when_off(settings, interaction.user())? {
            return Ok(refusal);
        }
        self.discord.defer_reply(interaction, true).await?;
        let reporter = &interaction.member;
        let id = interaction.custom_id.trim_start_matches(REPORT_FORM);
        let draft = id
            .parse()
            .ok()
            .and_then(|id| self.reports.take_draft((settings.id, reporter.id(), id)));
        let Some(message) = draft else {
            let variables = user_variables("requester", interaction.user());
            return settings.reply("message_report.invalid_message", variables);
        };
        let reason = interaction.field("reason");
        self.submit_report(settings, reporter, &message, reason)
            .await
    }

    /// Checks whether someone may report a message, and gets the answer that says they may not.
    async fn refuse_report(
        &self,
        settings: &GuildSettings,
        reporter: &Member,
        message: &ReceivedMessage,
    ) -> Result<Option<Reply>, Failure> {
        let own = &settings.data.message_reports;
        let variables = people(reporter, message);
        let refuse = |key: &str, variables| {
            let reply = settings.reply(&format!("message_report.{key}"), variables);
            reply.map(Some)
        };
        if !are_on(settings) {
            return refuse("not_configured", variables);
        }
        if message.author.id == reporter.id() {
            return refuse("self", variables);
        }
        let now = Timestamp::now().as_millisecond();
        if let Some(block) = own.block_of(&reporter.id().to_string(), now) {
            let mut variables = user_variables("requester", &reporter.user);
            variables.extend(object!({ "message_report_block_until": block.until }));
            return refuse("reporter_blacklisted", variables);
        }
        if message.is_by_bot() || !WRITTEN.contains(&message.kind) {
            return refuse("automated_message", variables);
        }
        if !own.enforce_member_in_guild && own.immune_roles.is_empty() {
            return Ok(None);
        }
        let author = self.discord.member(settings.id, message.author.id).await?;
        match author {
            None if own.enforce_member_in_guild => refuse("member_required", variables),
            Some(author) if author.roles.iter().any(|id| names(&own.immune_roles, *id)) => {
                refuse("immune", variables)
            }
            _ => Ok(None),
        }
    }

    async fn submit_report(
        &self,
        settings: &GuildSettings,
        reporter: &Member,
        message: &ReceivedMessage,
        reason: Option<&str>,
    ) -> Result<Reply, Failure> {
        if let Some(refusal) = self.refuse_report(settings, reporter, message).await? {
            return Ok(refusal);
        }
        let (guild_id, own) = (settings.id, &settings.data.message_reports);
        let mut variables = people(reporter, message);
        let refuse =
            |key: &str, variables| settings.reply(&format!("message_report.{key}"), variables);
        let given = reason.map(trim).filter(|reason| !reason.is_empty());
        let reason = given.or(own.default_reason.as_deref());
        if own.enforce_report_reason && reason.is_none() {
            return refuse("reason_required", variables);
        }
        if reason.is_some_and(|reason| length(reason) > MAX_REASON_LENGTH) {
            return refuse("reason_too_long", variables);
        }

        let ends_after = own.auto_disregard_after.as_deref().and_then(parse_duration);
        let stored = message.stored(guild_id);
        let new = NewReport {
            guild_id,
            message_id: message.id,
            channel_id: message.channel_id,
            author_id: message.author.id,
            content: self.reported_content(guild_id, &stored),
            created_at: stored.created_at,
            attachment_urls: stored.attachment_urls,
            reference: self.find_reference(guild_id, message).await?.map(
                |(id, channel_id, replied)| NewReference {
                    id,
                    channel_id,
                    message: replied.map(|message| ReferenceMessage {
                        author_id: message.author_id,
                        content: self.reported_content(guild_id, &message),
                        attachment_urls: message.attachment_urls,
                        created_at: message.created_at,
                    }),
                },
            ),
            reporter_id: reporter.id(),
            reason: reason.map(str::to_owned),
            ends_at: ends_after.and_then(until),
        };
        let limit = settings.limit(Limit::OpenMessageReports);
        let report = match queries::store(&self.database, new, limit).await? {
            Stored::Full => {
                variables.extend(object!({ "open_limit": limit }));
                return refuse("limit_reached", variables);
            }
            Stored::Existing(report) => {
                variables.extend(report.variables(None, 0));
                return refuse("already_reported", variables);
            }
            Stored::Joined(report) => {
                self.update_report_card(settings, &report, &message.author)
                    .await;
                report
            }
            Stored::New(report) => {
                let id = report.id;
                let published = self.publish_report(settings, &report, &message.author);
                let Some(report) = published.await? else {
                    let mut connection = self.database.get().await?;
                    queries::delete_pending(&mut connection, &report).await?;
                    variables.extend(object!({ "message_report_id": id }));
                    return refuse("submission_failed", variables);
                };
                report
            }
        };
        variables.extend(report.variables(None, 0));
        settings.reply("message_report.submitted", variables)
    }

    /// Writes a message's text the way reports keep it.
    pub(super) fn reported_content(&self, guild_id: GuildId, message: &Message) -> String {
        let content = message.content.as_deref();
        let content = content.filter(|content| !content.is_empty());
        self.cache
            .with_names(guild_id, content.unwrap_or(NO_CONTENT))
    }

    /// Finds the message that another replies to: its ID, its channel, and itself if it's known.
    async fn find_reference(
        &self,
        guild_id: GuildId,
        message: &ReceivedMessage,
    ) -> Result<Option<(MessageId, Option<crate::ids::ChannelId>, Option<Message>)>, Failure> {
        let Some(id) = message.reference_id() else {
            return Ok(None);
        };
        let replied = match &message.referenced_message {
            Some(replied) => Some(replied.stored(guild_id)),
            None => self.messages.get(guild_id, id).await?,
        };
        let channel_id = replied.as_ref().map(|replied| replied.channel_id);
        let channel_id = channel_id.or_else(|| message.reference_channel_id());
        Ok(Some((id, channel_id, replied)))
    }
}
