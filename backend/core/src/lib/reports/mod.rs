//! Members reporting messages to a server's moderators.

mod queries;
mod review;

use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
    time::Duration,
};

use diesel::Queryable;
use futures_util::future::join_all;
use jiff::Timestamp;
use queries::{NewReference, NewReport, ReferenceMessage, Stored};
use repaint_config::{moderation::DeletionOutcome, tiers::Limit};
use repaint_database::tables::{
    MessageDeletionSource, MessageReportAutoReason, MessageReportStatus,
};
use repaint_responses::{
    Object, Rendered, break_mass_mentions, fit_quoted_budget, share_text_budget,
};
use repaint_text::{length, parse_duration, trim};
use serde_json::json;
use tokio::time::Instant;
use twilight_model::id::marker::{ChannelMarker, GuildMarker, MessageMarker, UserMarker};

use crate::{
    app::App,
    lib::{
        audit_log::{Action, Actor, Event, Reference},
        cache::{Member, User},
        deletions::Deleted,
        discord::{ReceivedMessage, Webhook},
        error_log::{Problem, Report},
        handling::{Failure, Interaction, Place, Reply},
        infractions::{MAX_REASON_LENGTH, until},
        logging::{Category, names},
        messages::Message,
        reviews::{notify_mentions, with_mentions},
        settings::GuildSettings,
        utils::{ChannelId, GuildId, MessageId, SavedId, UserId, lock},
        variables::{iso, member_variables, object, seconds, user_variables},
    },
};

pub use review::{
    ACTIONS_MENU, Leaderboard, PUNISH_FORM, Review, ReviewerAction, SEARCH_BUTTONS, can_review,
    punish_form,
};

/// The characters that the messages quoted on a report's card share.
const QUOTED_BUDGET: usize = 1_800;

/// The most of them that one message takes.
const MOST_QUOTED: usize = 1_024;

/// A message that members reported.
#[derive(Clone, Debug, Queryable)]
pub struct MessageReport {
    pub id: i32,
    #[diesel(deserialize_as = SavedId<GuildMarker>)]
    pub guild_id: GuildId,
    #[diesel(deserialize_as = SavedId<MessageMarker>)]
    pub message_id: MessageId,
    #[diesel(deserialize_as = SavedId<ChannelMarker>)]
    pub channel_id: ChannelId,
    #[diesel(deserialize_as = SavedId<UserMarker>)]
    pub author_id: UserId,
    pub message_url: String,
    pub message_content: Option<String>,
    pub attachment_urls: Option<Vec<String>>,
    pub message_created_at: Timestamp,
    /// Its text after the latest edit made while the report was open.
    pub message_edited_content: Option<String>,
    pub message_edited_at: Option<Timestamp>,
    /// The message it replies to.
    pub reference_id: Option<SavedId<MessageMarker>>,
    pub reference_channel_id: Option<SavedId<ChannelMarker>>,
    /// None when nothing more is known about that message.
    pub reference_author_id: Option<SavedId<UserMarker>>,
    pub reference_url: Option<String>,
    pub reference_content: Option<String>,
    pub reference_attachment_urls: Option<Vec<String>>,
    pub reference_created_at: Option<Timestamp>,
    #[diesel(deserialize_as = SavedId<UserMarker>)]
    pub reported_by: UserId,
    /// Who reported it too, while it was open.
    pub additional_reporters: Option<Vec<String>>,
    pub report_reason: Option<String>,
    pub reported_at: Timestamp,
    /// When it's disregarded if nobody reviews it.
    pub auto_disregard_at: Option<Timestamp>,
    pub auto_reason: Option<MessageReportAutoReason>,
    pub status: MessageReportStatus,
    pub review_message_id: Option<SavedId<MessageMarker>>,
    pub review_channel_id: Option<SavedId<ChannelMarker>>,
    pub message_deleted: bool,
    pub message_deleted_by: Option<String>,
    pub message_deleted_source: Option<MessageDeletionSource>,
    pub reference_deleted: bool,
    pub reference_deleted_by: Option<String>,
    pub reference_deleted_source: Option<MessageDeletionSource>,
    pub resolved_by: Option<String>,
    pub resolved_at: Option<Timestamp>,
}

/// Which of a report's messages something is about.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Part {
    /// The reported message.
    Original,
    /// The one it replies to.
    Reference,
}

impl MessageReport {
    fn others(&self) -> &[String] {
        self.additional_reporters.as_deref().unwrap_or_default()
    }

    fn is_reported_by(&self, id: UserId) -> bool {
        let is_them = |other: &String| other.parse() == Ok(id);
        self.reported_by == id || self.others().iter().any(is_them)
    }

    /// Describes it for messages.
    ///
    /// # Arguments
    ///
    /// * `review` - What was done about it.
    /// * `mention_length` - How long the role mentions on the same card are. The quoted messages
    ///   make room for them.
    fn variables(&self, review: Option<&str>, mention_length: usize) -> Object {
        use MessageReportStatus::{AutoDisregarded, AutoResolved, Disregarded, Pending, Resolved};
        let safe = |text: &Option<String>| text.as_deref().map(break_mass_mentions);
        let lines = |urls: &Option<Vec<String>>| {
            let urls = urls.as_deref().unwrap_or_default().join("\n");
            (!urls.is_empty()).then_some(urls)
        };
        let is_edited = self.message_edited_at.is_some();

        // What the card doesn't show is empty, so it takes nothing from the rest.
        let message = quote(&self.message_content, &self.attachment_urls);
        let edit = if is_edited {
            quote(&self.message_edited_content, &None)
        } else {
            String::new()
        };
        let reference = match (self.reference_id, self.reference_author_id) {
            (None, _) => String::new(),
            (_, Some(_)) => quote(&self.reference_content, &self.reference_attachment_urls),
            (_, None) => "*Reference details are no longer available.*".to_owned(),
        };
        let budget = fit_quoted_budget(QUOTED_BUDGET, mention_length);
        let [message, edit, reference] =
            share_text_budget([&message, &edit, &reference], budget, MOST_QUOTED);

        let others = self.others().iter().map(|id| format!("\n<@{id}>"));
        let reporters: String = std::iter::once(format!("<@{}>", self.reported_by))
            .chain(others)
            .collect();
        let message_deleter =
            describe_deleter(self.message_deleted_source, &self.message_deleted_by);
        let reference_deleter =
            describe_deleter(self.reference_deleted_source, &self.reference_deleted_by);
        let is_by_moderator = matches!(
            self.message_deleted_source,
            Some(MessageDeletionSource::Moderator | MessageDeletionSource::Reviewer)
        );

        let mut variables = object!({
            "message_report_id": self.id,
            "message_report_status": self.status.name(),
            "message_report_review_action": review,
            "message_report_message_id": self.message_id,
            "message_report_channel_id": self.channel_id,
            "message_report_message_url": self.message_url,
            "message_report_message_content": safe(&self.message_content),
            "message_report_message_display": message,
            "message_report_message_edited": is_edited,
            "message_report_edited_content": is_edited.then_some(edit),
            "message_report_edited_at": self.message_edited_at.map(iso),
            "message_report_edited_timestamp": self.message_edited_at.map(seconds),
            "message_report_attachment_urls": lines(&self.attachment_urls),
            "message_report_message_created_at": iso(self.message_created_at),
            "message_report_message_created_timestamp": seconds(self.message_created_at),
            "message_report_reference_id": self.reference_id.map(|id| id.0),
            "message_report_reference_author_id": self.reference_author_id.map(|id| id.0),
            "message_report_reference_url": self.reference_url,
            "message_report_reference_content": safe(&self.reference_content),
            "message_report_reference_display": self.reference_id.map(|_| reference),
            "message_report_reference_attachment_urls": lines(&self.reference_attachment_urls),
            "message_report_reference_created_at": self.reference_created_at.map(iso),
            "message_report_reference_created_timestamp": self.reference_created_at.map(seconds),
            "message_report_reason": safe(&self.report_reason),
            "message_report_reported_at": iso(self.reported_at),
            "message_report_reported_timestamp": seconds(self.reported_at),
            "message_report_auto_disregard_at": self.auto_disregard_at.map(iso),
            "message_report_auto_disregard_timestamp": self.auto_disregard_at.map(seconds),
        });

        variables.extend(object!({
            "message_report_primary_reporter_id": self.reported_by,
            "message_report_reporter_mentions": reporters,
            "message_report_reporter_count": 1 + self.others().len(),
            "message_report_review_message_id": self.review_message_id.map(|id| id.0),
            "message_report_review_channel_id": self.review_channel_id.map(|id| id.0),
            "message_report_message_deleted": self.message_deleted,
            "message_report_message_deleter": self.message_deleted.then_some(message_deleter),
            "message_report_message_deleted_by_moderator": is_by_moderator,
            "message_report_can_delete_message": !self.message_deleted,
            "message_report_message_deleted_by": self.message_deleted_by,
            "message_report_reference_deleted": self.reference_deleted,
            "message_report_reference_deleter": self.reference_deleted.then_some(reference_deleter),
            "message_report_can_delete_reference":
                self.reference_id.is_some() && !self.reference_deleted,
            "message_report_reference_deleted_by": self.reference_deleted_by,
            "message_report_resolved_by": self.resolved_by,
            "message_report_resolved_at": self.resolved_at.map(iso),
            "message_report_resolved_timestamp": self.resolved_at.map(seconds),
            "message_report_is_pending": self.status == Pending,
            "message_report_is_resolved": self.status == Resolved,
            "message_report_is_disregarded": self.status == Disregarded,
            "message_report_is_automatic": matches!(self.status, AutoResolved | AutoDisregarded),
            "message_report_closed_by_ban":
                self.auto_reason == Some(MessageReportAutoReason::AuthorBanned),
            "message_report_closed_by_deletion":
                self.auto_reason == Some(MessageReportAutoReason::MessageDeleted),
        }));

        variables
    }
}

/// Writes a message's text and files, one per line.
fn quote(content: &Option<String>, urls: &Option<Vec<String>>) -> String {
    let content = content.as_deref().map(trim).unwrap_or_default();
    let mut quote = if content.is_empty() {
        "*No text content.*".to_owned()
    } else {
        break_mass_mentions(content)
    };
    for url in urls.iter().flatten() {
        quote.push('\n');
        quote.push_str(url);
    }

    quote
}

/// Says who deleted a message, to follow "deleted by". Older reports don't say how it went.
pub fn describe_deleter(
    source: Option<MessageDeletionSource>,
    actor_id: &Option<String>,
) -> String {
    use MessageDeletionSource::{Author, Ban, Bot, Moderator, Repaint, Reviewer, Unknown};
    let actor = actor_id.as_ref().map(|id| format!("<@{id}>"));
    let otherwise = |phrase: &str| actor.clone().unwrap_or_else(|| phrase.to_owned());

    match source {
        Some(Repaint) => "Repaint".to_owned(),
        Some(Reviewer | Moderator) => otherwise("a moderator"),
        Some(Bot) => otherwise("a bot"),
        Some(Ban) => match actor {
            Some(actor) => format!("a ban from {actor}"),
            None => "a ban".to_owned(),
        },
        Some(Author) => "its author or a bot".to_owned(),
        Some(Unknown) => "an unknown source".to_owned(),
        None => otherwise("an unknown source"),
    }
}

/// Whether a server takes reports and has a place to review them.
pub fn are_on(settings: &GuildSettings) -> bool {
    let own = &settings.data.message_reports;
    own.enabled && own.webhook.is_some()
}

/// Says that a server doesn't take reports, or gets none when it does.
pub fn refuse_when_off(settings: &GuildSettings, user: &User) -> Result<Option<Reply>, Failure> {
    if are_on(settings) {
        return Ok(None);
    }
    let variables = user_variables("requester", user);
    settings
        .reply("message_report.not_configured", variables)
        .map(Some)
}

// Reporting a message.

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
    fn keep(&self, guild_id: GuildId, author_id: UserId, id: i32) {
        let mut kept = lock(&self.kept);
        let now = Instant::now();
        kept.retain(|_, (_, ends)| *ends > now);
        kept.insert((guild_id, author_id), (id, now + BAN_LIFETIME));
    }

    /// Gets the report that a ban came from, and forgets it.
    fn take_kept(&self, guild_id: GuildId, author_id: UserId) -> Option<i32> {
        let (id, ends) = lock(&self.kept).remove(&(guild_id, author_id))?;
        (ends > Instant::now()).then_some(id)
    }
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

        let reporter = &interaction.member;
        let own = &settings.data.message_reports;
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

        let guild_id = settings.id;
        let own = &settings.data.message_reports;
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

                if let Some(app) = self.own.upgrade() {
                    let guild_id = settings.id;
                    let author_id = report.author_id;
                    let place = (report.channel_id, report.message_id);
                    self.tasks.spawn(async move {
                        let sent = app.report_filed(guild_id, id, place, author_id);
                        if let Err(failure) = sent.await {
                            let operation = "Could not send a report as a signal.";
                            app.report(&failure, operation, Place::server(guild_id));
                        }
                    });
                }

                report
            }
        };

        variables.extend(report.variables(None, 0));

        settings.reply("message_report.submitted", variables)
    }

    /// Writes a message's text the way reports keep it.
    fn reported_content(&self, guild_id: GuildId, message: &Message) -> String {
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
    ) -> Result<
        Option<(
            MessageId,
            Option<crate::lib::utils::ChannelId>,
            Option<Message>,
        )>,
        Failure,
    > {
        let Some(id) = message.reference_id() else {
            return Ok(None);
        };

        let replied = match &message.referenced_message {
            Some(replied) => Some(replied.stored(guild_id)),
            None => self.messages.get(guild_id, id).await?,
        };
        let channel_id = replied
            .as_ref()
            .map(|replied| replied.channel_id)
            .or_else(|| message.reference_channel_id());

        Ok(Some((id, channel_id, replied)))
    }
}

// The message in the review channel that shows a report.

const KEY: &str = "message_report.review";
const RENDER: &str = "Render a report review message.";
const DELIVER: &str = "Deliver a message-report review message.";

fn place(settings: &GuildSettings) -> Place<'static> {
    let webhook = settings.data.message_reports.webhook.as_ref();
    Place {
        channel_id: webhook.and_then(|webhook| webhook.channel_id.parse().ok()),
        ..Place::server(settings.id)
    }
}

/// Describes an open report and whoever wrote its message.
fn open_variables(settings: &GuildSettings, report: &MessageReport, author: &User) -> Object {
    let mentions = notify_mentions(&settings.data.message_reports.notify_roles);
    let mention_length = mentions.as_deref().map_or(0, length);
    let mut variables = user_variables("target", author);
    variables.extend(report.variables(None, mention_length));
    variables.extend(object!({ "message_report_notify_role_mentions": mentions }));
    variables
}

/// Whether a card made from one state of a report would show something else for another.
fn looks_different(before: &MessageReport, after: &MessageReport) -> bool {
    before.message_deleted != after.message_deleted
        || before.message_deleted_by != after.message_deleted_by
        || before.reference_deleted != after.reference_deleted
        || before.reference_deleted_by != after.reference_deleted_by
        || before.others() != after.others()
}

impl App {
    /// Gets where a server reviews its reports. A setting that isn't a webhook is reported.
    fn report_webhook(&self, settings: &GuildSettings) -> Option<Webhook> {
        let saved = settings.data.message_reports.webhook.as_ref()?;
        let webhook = Webhook::parse(&saved.url);
        if webhook.is_none() {
            let operation = "Deliver a report review message.";
            let report = Report::new(settings.id, Problem::InvalidWebhook, operation);
            self.errors.record(report);
        }
        webhook
    }

    /// Posts a new report where it's reviewed, or gets none when that fails.
    async fn publish_report(
        &self,
        settings: &GuildSettings,
        report: &MessageReport,
        author: &User,
    ) -> Result<Option<MessageReport>, Failure> {
        let Some(webhook) = self.report_webhook(settings) else {
            return Ok(None);
        };

        let latest = async || {
            let mut connection = self.database.get().await?;
            let latest = queries::find(&mut connection, report.guild_id, report.id).await?;
            Ok::<_, Failure>(latest.unwrap_or_else(|| report.clone()))
        };
        let shown = latest().await?;
        let body = match settings.render(KEY, open_variables(settings, &shown, author))? {
            Rendered::Ready { body, .. } => body,
            Rendered::Invalid(_) => {
                let place = Place {
                    response_key: Some(KEY),
                    ..Place::server(settings.id)
                };
                self.report_message(settings.id, place, RENDER);
                return Ok(None);
            }
            Rendered::Skipped(_) => return Ok(None),
        };

        let body = with_mentions(body, &settings.data.message_reports.notify_roles);
        let message = match self.discord.post(&webhook, &body, &[]).await {
            Ok(message) => message,
            Err(error) => {
                self.report(&error.into(), DELIVER, place(settings));
                return Ok(None);
            }
        };

        let mut connection = self.database.get().await?;
        let channel_id = message.channel_id;
        let id = message.id;
        let published =
            queries::set_review_message(&mut connection, &shown, channel_id, id).await?;
        drop(connection);

        if published.is_none() {
            if let Err(error) = self.discord.delete_webhook_message(&webhook, id).await {
                self.report(&error.into(), DELIVER, place(settings));
            }
            return Ok(None);
        }

        // Others may have reported or deleted the message while its card was posted.
        let latest = latest().await?;
        if looks_different(&shown, &latest) {
            self.update_report_card(settings, &latest, author).await;
        }

        Ok(Some(latest))
    }

    /// Shows an open report's latest state on its card.
    async fn update_report_card(
        &self,
        settings: &GuildSettings,
        report: &MessageReport,
        author: &User,
    ) {
        let variables = open_variables(settings, report, author);
        let operation = "Update a report review message.";
        self.change_report_card(settings, report, KEY, variables, operation)
            .await;
    }

    async fn change_report_card(
        &self,
        settings: &GuildSettings,
        report: &MessageReport,
        key: &str,
        variables: Object,
        operation: &str,
    ) {
        let Some(webhook) = self.report_webhook(settings) else {
            return;
        };
        let Some(id) = report.review_message_id else {
            return;
        };

        let edited = self.edit_review(settings, &webhook, id.0, key, variables, operation);

        match edited.await {
            Ok(true) => {}
            Ok(false) => self.report_message(settings.id, Place::server(settings.id), RENDER),
            Err(failure) => {
                self.report(&failure, DELIVER, place(settings));
            }
        }
    }

    /// Logs a report that was closed, and shows that on its card or deletes it.
    ///
    /// # Arguments
    ///
    /// * `ending` - The end of the card's name, such as `resolved`.
    async fn finish_report_card(
        &self,
        settings: &GuildSettings,
        report: &MessageReport,
        ending: &str,
        variables: Object,
    ) {
        let category = Category::Reports;
        let log = "logging.report_reviewed";
        self.send_log(settings, category, log, variables.clone(), &[])
            .await;
        if !settings.data.message_reports.delete_submission_on_review {
            let key = format!("message_report.reviewed_{ending}");
            let operation = "Finish a report review message.";
            self.change_report_card(settings, report, &key, variables, operation)
                .await;
            return;
        }

        let webhook = self.report_webhook(settings);

        if let (Some(webhook), Some(id)) = (webhook, report.review_message_id)
            && let Err(error) = self.discord.delete_webhook_message(&webhook, id.0).await
        {
            self.report(&error.into(), DELIVER, place(settings));
        }
    }
}

// What closes a report without a reviewer, and what changes one that's still open.

/// How Repaint closes a report by itself.
#[derive(Clone, Copy)]
enum Ending {
    Resolved,
    Disregarded,
}

impl Ending {
    fn status(self) -> MessageReportStatus {
        match self {
            Self::Resolved => MessageReportStatus::AutoResolved,
            Self::Disregarded => MessageReportStatus::AutoDisregarded,
        }
    }

    /// What its card says, and the end of the card's name.
    fn names(self) -> (&'static str, &'static str) {
        match self {
            Self::Resolved => ("Auto-Resolved", "auto_resolved"),
            Self::Disregarded => ("Auto-Disregarded", "auto_disregarded"),
        }
    }
}

/// Gets what the server wants for a report whose message was deleted. Nothing happens when it's
/// unknown who did it.
fn wanted(settings: &GuildSettings, source: MessageDeletionSource) -> Option<Ending> {
    use MessageDeletionSource::{Author, Ban, Bot, Moderator, Repaint, Reviewer, Unknown};
    let outcomes = &settings.data.message_reports.automation.on_message_deleted;
    let outcome = match source {
        Repaint => outcomes.repaint,
        Reviewer => outcomes.reviewer,
        Moderator => outcomes.moderator,
        Bot => outcomes.bot,
        Ban => outcomes.ban,
        Author => outcomes.author,
        Unknown => return None,
    };

    match outcome {
        DeletionOutcome::Nothing => None,
        DeletionOutcome::Resolve => Some(Ending::Resolved),
        DeletionOutcome::Disregard => Some(Ending::Disregarded),
    }
}

impl App {
    /// Notes in the audit log that a report was closed.
    fn record_report_closing(&self, report: &MessageReport, actor: Actor, note: Option<&str>) {
        use MessageReportStatus::{AutoResolved, Resolved};
        let action = match report.status {
            Resolved | AutoResolved => Action::ReportResolved,
            _ => Action::ReportDisregarded,
        };
        self.audit.record(Event {
            target_id: Some(report.author_id),
            channel_id: Some(report.channel_id),
            reference: Some(Reference::Report(report.id)),
            note: note.map(str::to_owned),
            ..Event::new(report.guild_id, action, actor)
        });
    }

    /// Shows on a report's card that Repaint closed it.
    async fn show_report_ending(
        &self,
        settings: &GuildSettings,
        report: &MessageReport,
        author: &User,
        ending: Ending,
    ) -> Result<(), Failure> {
        let (label, name) = ending.names();
        let myself = self.myself(settings.id).await?;
        let mut variables = member_variables("reviewer", &self.cache, settings.id, &myself);
        variables.extend(user_variables("target", author));
        variables.extend(report.variables(Some(label), 0));
        self.finish_report_card(settings, report, name, variables)
            .await;
        Ok(())
    }

    /// Closes a report whose message was deleted, if the server wants that.
    ///
    /// # Returns
    ///
    /// Whether it was closed.
    async fn close_after_deletion(
        &self,
        settings: &GuildSettings,
        report: &MessageReport,
        source: MessageDeletionSource,
    ) -> Result<bool, Failure> {
        let ending = wanted(settings, source).filter(|_| settings.data.message_reports.enabled);
        let (Some(ending), Some(me)) = (ending, self.cache.me()) else {
            return Ok(false);
        };

        let mut connection = self.database.get().await?;
        let reason = Some(MessageReportAutoReason::MessageDeleted);
        let status = ending.status();
        let closed = queries::close(&mut connection, report, status, me.user.id, reason).await?;
        drop(connection);

        let Some(closed) = closed else {
            return Ok(false);
        };

        self.record_report_closing(&closed, Actor::repaint(), Some("Its message was deleted"));

        // It's closed whatever happens next, and whoever deleted the message shouldn't hear that
        // its card couldn't be changed.
        let shown = async {
            let author = self.known_user(closed.author_id).await?;
            self.show_report_ending(settings, &closed, &author, ending)
                .await
        };
        if let Err(failure) = shown.await {
            let operation = "Redraw a report a deleted-message rule closed.";
            self.report(&failure, operation, Place::server(settings.id));
        }

        Ok(true)
    }

    /// Updates the open reports about messages that were deleted, once it's known by whom.
    pub async fn reported_messages_deleted(
        self: &Arc<Self>,
        guild_id: GuildId,
        channel_id: ChannelId,
        ids: &[MessageId],
        is_bulk: bool,
    ) -> Result<(), Failure> {
        let at = Timestamp::now().as_millisecond();
        let settings = self.settings.guild(guild_id).await?;
        if !are_on(&settings) || ids.is_empty() {
            return Ok(());
        }

        let mut connection = self.database.get().await?;
        let reports = queries::pending_with(&mut connection, guild_id, channel_id, ids).await?;
        drop(connection);

        let updates = reports.iter().flat_map(|report| {
            let original = (ids.contains(&report.message_id) && !report.message_deleted)
                .then_some((Part::Original, report.message_id, Some(report.author_id)));
            let reference = report
                .reference_id
                .map(|id| id.0)
                .filter(|id| ids.contains(id) && !report.reference_deleted)
                .map(|id| {
                    let author_id = report.reference_author_id.map(|id| id.0);
                    (Part::Reference, id, author_id)
                });

            original
                .into_iter()
                .chain(reference)
                .map(move |found| (report, found))
        });

        let updated = join_all(updates.map(async |(report, (part, id, author_id))| {
            // Asking again for another report about the same message gives the same answer.
            let deleted = Deleted {
                guild_id,
                channel_id,
                id,
                author_id,
                at,
                is_bulk,
            };

            let by = self.attribute_deletion(deleted).await;

            let mut connection = self.database.get().await?;
            let marked = queries::mark_deleted(&mut connection, report, part, by, true).await?;
            drop(connection);

            // A review or the card's own button may have been faster.
            let Some(marked) = marked else {
                return Ok(());
            };

            self.show_deletion(&settings, &marked, part, by.source)
                .await
        }));

        updated.await.into_iter().collect()
    }

    /// Follows the server's rules for a report whose message was deleted, or shows it on the
    /// card. The rules are for the reported message, not for one it replies to.
    async fn show_deletion(
        &self,
        settings: &GuildSettings,
        report: &MessageReport,
        part: Part,
        source: MessageDeletionSource,
    ) -> Result<(), Failure> {
        if part == Part::Original && self.close_after_deletion(settings, report, source).await? {
            return Ok(());
        }
        let author = self.known_user(report.author_id).await?;
        self.update_report_card(settings, report, &author).await;
        Ok(())
    }

    /// Shows an edit on the cards of the open reports about a message.
    pub async fn reported_message_edited(
        &self,
        guild_id: GuildId,
        message: &ReceivedMessage,
    ) -> Result<(), Failure> {
        // Without an edit time, Discord only added or removed something of its own.
        let Some(edited_at) = message.edited_at() else {
            return Ok(());
        };

        let settings = self.settings.guild(guild_id).await?;
        if !settings.data.message_reports.enabled {
            return Ok(());
        }

        let content = self.reported_content(guild_id, &message.stored(guild_id));

        let mut connection = self.database.get().await?;
        let id = message.id;
        let edited = queries::record_edit(&mut connection, guild_id, id, &content, edited_at);
        let reports = edited.await?;
        drop(connection);

        for report in &reports {
            self.update_report_card(&settings, report, &message.author)
                .await;
        }

        Ok(())
    }

    /// Closes the reports about someone who was banned, except one that the ban came from.
    pub async fn resolve_reports(
        &self,
        settings: &GuildSettings,
        author: &User,
    ) -> Result<(), Failure> {
        let Some(me) = self.cache.me() else {
            return Ok(());
        };

        let kept = self.reports.take_kept(settings.id, author.id);

        let mut connection = self.database.get().await?;
        let own_id: UserId = me.user.id;
        let author_id = author.id;
        let closed =
            queries::resolve_about(&mut connection, settings.id, author_id, own_id, kept).await?;
        drop(connection);

        for report in &closed {
            self.record_report_closing(report, Actor::repaint(), Some("Its author was banned"));
        }

        for report in &closed {
            self.show_report_ending(settings, report, author, Ending::Resolved)
                .await?;
        }

        Ok(())
    }
}

/// Disregards the reports that nobody reviewed in time.
pub async fn end_reports(app: &App) -> Result<(), Failure> {
    let Some(me) = app.cache.me() else {
        return Ok(());
    };

    let mut connection = app.database.get().await?;
    let closed = queries::expire(&mut connection, me.user.id).await?;
    drop(connection);

    let mut by_server: HashMap<GuildId, Vec<MessageReport>> = HashMap::new();
    for report in closed {
        app.record_report_closing(
            &report,
            Actor::repaint(),
            Some("Nobody reviewed it in time"),
        );
        by_server.entry(report.guild_id).or_default().push(report);
    }

    for (guild_id, reports) in by_server {
        // One server's trouble mustn't keep the others' cards from changing.
        let shown = async {
            let settings = app.settings.guild(guild_id).await?;
            for report in &reports {
                let author = app.known_user(report.author_id).await?;
                app.show_report_ending(&settings, report, &author, Ending::Disregarded)
                    .await?;
            }
            Ok::<_, Failure>(())
        };

        if let Err(failure) = shown.await {
            let operation = "Show that a report expired.";
            app.report(&failure, operation, Place::server(guild_id));
        }
    }

    Ok(())
}
