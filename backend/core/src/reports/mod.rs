//! Members reporting messages to a server's moderators.

mod card;
mod closing;
mod queries;
mod review;
mod search;
mod submit;

use diesel::Queryable;
use jiff::Timestamp;
use repaint_database::tables::{
    MessageDeletionSource, MessageReportAutoReason, MessageReportStatus,
};
use repaint_responses::{Object, break_mass_mentions, fit_quoted_budget, share_text_budget};
use repaint_text::trim;
use twilight_model::id::marker::{ChannelMarker, GuildMarker, MessageMarker, UserMarker};

use crate::{
    cache::member::User,
    handling::{Failure, Reply},
    ids::{ChannelId, GuildId, MessageId, UserId},
    settings::GuildSettings,
    sql::SavedId,
    variables::{iso, object, seconds, user_variables},
};
pub use closing::end_reports;
pub use review::{ACTIONS_MENU, PUNISH_FORM, Review, ReviewerAction};
pub use search::{Leaderboard, SEARCH_BUTTONS};
pub use submit::{REPORT_FORM, Reports};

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
fn describe_deleter(source: Option<MessageDeletionSource>, actor_id: &Option<String>) -> String {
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
