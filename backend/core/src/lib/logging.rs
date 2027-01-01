//! Servers' logs, which go to the channels they chose for each kind.

use std::sync::Arc;

use repaint_config::guild::{
    Logging, MemberEvent, MessageEvent, ServerEvent, Webhook as SavedWebhook,
};
use repaint_responses::{Object, Rendered, RenderedText};
use repaint_text::format_number;
use serde_json::json;
use twilight_model::channel::ChannelType;

use crate::{
    app::App,
    lib::{
        cache::{Changed, Channel, Member, Role},
        discord::{File, ReceivedMessage, Webhook, WebhookMessage},
        error_log::{Problem, Report},
        handling::{Failure, Place},
        media,
        messages::Message,
        purge::Purged,
        settings::GuildSettings,
        transcripts::NewTranscript,
        utils::{ChannelId, GuildId, MessageId, RoleId, UserId, created_at, shorten},
        variables::{iso, object},
    },
};

/// What a log is about, which decides where it goes.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Category {
    Automod,
    Infractions,
    Evidence,
    QuickMutes,
    QuickPurges,
    QuickMuteResults,
    QuickPurgeResults,
    Reports,
    BanRequests,
    BanRequestResults,
    Messages,
    Members,
    Channels,
    JoinProtection,
    NameFilter,
    Detection,
    Roles,
}

/// What a server leaves out of a kind of log.
#[derive(Default)]
struct Ignored<'a> {
    bots: bool,
    users: &'a [String],
    roles: &'a [String],
    channels: &'a [String],
}

/// Who and what a log would be about.
#[derive(Clone, Copy, Debug, Default)]
pub struct Subject<'a> {
    pub user_id: Option<UserId>,
    pub is_bot: bool,
    /// The member's roles, when they're not the ones they have now.
    pub roles: Option<&'a [RoleId]>,
    pub channel_id: Option<ChannelId>,
    /// The channel's category or a thread's channel, when the channel itself isn't known.
    pub parent_id: Option<ChannelId>,
}

impl Category {
    /// Gets where its logs go.
    pub fn webhooks(self, logging: &Logging) -> &[SavedWebhook] {
        match self {
            Self::Automod => &logging.automod.webhooks,
            Self::Infractions => &logging.infractions.destination.webhooks,
            Self::Evidence => &logging.evidence.destination.webhooks,
            Self::QuickMutes => &logging.quick_mutes.destination.webhooks,
            Self::QuickPurges => &logging.quick_purges.destination.webhooks,
            Self::QuickMuteResults => &logging.quick_mute_results.webhooks,
            Self::QuickPurgeResults => &logging.quick_purge_results.webhooks,
            Self::Reports => &logging.reports.webhooks,
            Self::BanRequests => &logging.ban_requests.webhooks,
            Self::BanRequestResults => &logging.ban_request_results.webhooks,
            Self::Messages => &logging.messages.destination.webhooks,
            Self::Members => &logging.members.destination.webhooks,
            Self::Channels => &logging.channels.destination.webhooks,
            Self::JoinProtection => &logging.join_protection.webhooks,
            Self::NameFilter => &logging.name_filter.webhooks,
            Self::Detection => &logging.detection.webhooks,
            Self::Roles => &logging.roles.destination.webhooks,
        }
    }

    fn ignored(self, logging: &Logging) -> Ignored<'_> {
        match self {
            Self::Infractions => Ignored {
                users: &logging.infractions.ignored_users,
                roles: &logging.infractions.ignored_roles,
                ..Ignored::default()
            },
            Self::QuickMutes | Self::QuickPurges => {
                let log = if self == Self::QuickMutes {
                    &logging.quick_mutes
                } else {
                    &logging.quick_purges
                };
                Ignored {
                    bots: false,
                    users: &log.ignored_users,
                    roles: &log.ignored_roles,
                    channels: &log.ignored_channels,
                }
            }
            Self::Messages => Ignored {
                bots: logging.messages.ignore_bots,
                users: &logging.messages.ignored_users,
                roles: &logging.messages.ignored_roles,
                channels: &logging.messages.ignored_channels,
            },
            Self::Members => Ignored {
                bots: logging.members.ignore_bots,
                users: &logging.members.ignored_users,
                roles: &logging.members.ignored_roles,
                channels: &[],
            },
            Self::Channels => Ignored {
                channels: &logging.channels.ignored_channels,
                ..Ignored::default()
            },
            Self::Roles => Ignored {
                roles: &logging.roles.ignored_roles,
                ..Ignored::default()
            },
            _ => Ignored::default(),
        }
    }
}

impl App {
    /// Writes one of a server's messages into a file. It's left out when that fails.
    pub fn text_file(
        &self,
        settings: &GuildSettings,
        key: &str,
        variables: Object,
        name: String,
        operation: &str,
    ) -> Vec<File> {
        let place = Place {
            response_key: Some(key),
            ..Place::server(settings.id)
        };
        let text = match settings.render_text(key, variables) {
            Ok(RenderedText::Ready(text)) => text,
            Ok(RenderedText::Skipped(_)) => return Vec::new(),
            Ok(RenderedText::Invalid(_)) => {
                self.report_message(settings.id, place, operation);
                return Vec::new();
            }
            Err(error) => {
                self.report(&error.into(), operation, place);
                return Vec::new();
            }
        };

        vec![File {
            name,
            data: text.into_bytes(),
            content_type: Some("text/plain; charset=utf-8".to_owned()),
        }]
    }

    /// Sends a log to every channel its server chose. What goes wrong is reported, and never
    /// stops what's being logged.
    ///
    /// # Returns
    ///
    /// The messages that were sent.
    pub async fn send_log(
        &self,
        settings: &GuildSettings,
        category: Category,
        key: &str,
        variables: Object,
        files: &[File],
    ) -> Vec<WebhookMessage> {
        let webhooks = category.webhooks(&settings.data.logging);
        if webhooks.is_empty() {
            return Vec::new();
        }

        let id = |name| {
            let id = variables.get(name)?.as_str()?;
            id.parse::<UserId>().ok()
        };
        let target_id = id("target_id");
        let has_exclusions = matches!(
            category,
            Category::QuickMutes | Category::QuickPurges | Category::Infractions
        );
        if has_exclusions {
            let subject = Subject {
                user_id: target_id,
                channel_id: id("channel_id").map(|id| id.cast()),
                ..Subject::default()
            };
            if self.is_log_ignored(settings, category, subject) {
                return Vec::new();
            }
        }

        let place = Place {
            guild_id: Some(settings.id),
            target_id: target_id.map(|id| id.cast()),
            response_key: Some(key),
            ..Place::default()
        };

        let body = match settings.render(key, variables) {
            Ok(Rendered::Ready { body, .. }) => body,
            Ok(Rendered::Invalid(_)) => {
                self.report_message(settings.id, place, "Render a server log.");
                return Vec::new();
            }
            Ok(Rendered::Skipped(_)) => return Vec::new(),
            Err(error) => {
                self.report(&error.into(), "Render a server log.", place);
                return Vec::new();
            }
        };

        self.post_to_webhooks(webhooks, &body, files, place, "Send a server log.")
            .await
    }

    /// Posts a message to each of a server's webhooks. One that fails is reported, and doesn't
    /// stop the others.
    pub async fn post_to_webhooks(
        &self,
        webhooks: &[SavedWebhook],
        body: &Object,
        files: &[File],
        place: Place<'_>,
        operation: &str,
    ) -> Vec<WebhookMessage> {
        let sending = webhooks.iter().map(async |webhook| {
            let place = Place {
                channel_id: webhook.channel_id.parse().ok(),
                ..place
            };
            let Some(webhook) = Webhook::parse(&webhook.url) else {
                self.report(&Failure::Setting(Problem::InvalidWebhook), operation, place);
                return None;
            };

            match self.discord.post(&webhook, body, files).await {
                Ok(message) => Some(message),
                Err(error) => {
                    self.report(&error.into(), operation, place);
                    None
                }
            }
        });

        let sent = futures_util::future::join_all(sending).await;
        sent.into_iter().flatten().collect()
    }

    /// Sends the log of something that happened in Discord.
    async fn send_event_log(
        &self,
        settings: &GuildSettings,
        category: Category,
        event: &str,
        mut variables: Object,
    ) {
        variables.insert("event".to_owned(), event.into());
        let key = format!("logging.{event}");
        self.send_log(settings, category, &key, variables, &[])
            .await;
    }

    /// Notes in a server's error log that one of its messages can't be sent as it is.
    pub fn report_message(&self, guild_id: GuildId, place: Place<'_>, operation: &str) {
        self.errors.record(Report {
            channel_id: place.channel_id,
            target_id: place.target_id,
            response_key: place.response_key,
            ..Report::new(guild_id, Problem::InvalidResponse, operation)
        });
    }

    /// Whether a server leaves something out of a kind of log.
    pub fn is_log_ignored(
        &self,
        settings: &GuildSettings,
        category: Category,
        subject: Subject<'_>,
    ) -> bool {
        let ignored = category.ignored(&settings.data.logging);
        if ignored.bots && subject.is_bot {
            return true;
        }
        if subject.user_id.is_some_and(|id| names(ignored.users, id)) {
            return true;
        }

        if !ignored.roles.is_empty() {
            let member = match (subject.roles, subject.user_id) {
                (None, Some(id)) => self.cache.member(settings.id, id),
                _ => None,
            };
            let roles = subject
                .roles
                .or(member.as_ref().map(|member| &*member.roles));
            if roles
                .unwrap_or_default()
                .iter()
                .any(|id| names(ignored.roles, *id))
            {
                return true;
            }
        }

        // A thread is in a channel, which is in a category.
        let mut next = subject.channel_id.filter(|_| !ignored.channels.is_empty());
        for _ in 0..3 {
            let Some(id) = next else { break };
            if names(ignored.channels, id) {
                return true;
            }

            let channel = self.cache.channel(settings.id, id);
            next = channel.and_then(|channel| channel.parent_id);

            if next.is_none() && Some(id) == subject.channel_id {
                next = subject.parent_id;
            }
        }

        false
    }
}

/// Whether a list from the settings has an ID.
pub fn names<Kind>(list: &[String], id: twilight_model::id::Id<Kind>) -> bool {
    list.iter().any(|known| known.parse() == Ok(id.get()))
}

// Compares settings before and after an event, for logs that people read.

/// The most text a message's variable has, and the short version of it, which fits in the field of
/// an embed.
const MAX_LENGTH: usize = 1_500;
pub const SHORT_LENGTH: usize = 1_024;

const UNKNOWN: &str = "Previous values unavailable.";

/// Settings by the names people see, in order.
pub type Values = Vec<(&'static str, String)>;

/// Lists settings.
pub fn describe(values: Option<&Values>) -> String {
    let Some(values) = values else {
        return UNKNOWN.to_owned();
    };
    let lines: Vec<_> = values
        .iter()
        .map(|(name, value)| format!("**{name}:** {value}"))
        .collect();
    shorten(&lines.join("\n"), MAX_LENGTH)
}

/// Lists what's different.
pub fn differences(before: Option<&Values>, after: Option<&Values>) -> String {
    let (Some(before), Some(after)) = (before, after) else {
        return UNKNOWN.to_owned();
    };

    fn find<'a>(values: &'a Values, name: &str) -> Option<&'a str> {
        let mut values = values.iter();
        let found = values.find(|(known, _)| *known == name)?;
        Some(&found.1)
    }
    let new = after
        .iter()
        .filter(|(name, _)| find(before, name).is_none());
    let lines: Vec<_> = before
        .iter()
        .chain(new)
        .map(|(name, _)| (name, find(before, name), find(after, name)))
        .filter(|(_, before, after)| before != after)
        .map(|(name, before, after)| {
            let text = |value: Option<&str>| shorten(value.unwrap_or("None"), MAX_LENGTH);
            format!("**{name}:** {} → {}", text(before), text(after))
        })
        .collect();

    shorten(&lines.join("\n"), MAX_LENGTH)
}

/// Describes a change for messages.
pub fn change_variables(before: Option<&Values>, after: Option<&Values>) -> Object {
    let changes = differences(before, after);
    let before = describe(before);
    let after = describe(after);

    object!({
        "before_short": shorten(&before, SHORT_LENGTH),
        "before": before,
        "after_short": shorten(&after, SHORT_LENGTH),
        "after": after,
        "changes": changes,
    })
}

pub fn yes_or_no(value: bool) -> String {
    if value { "Yes" } else { "No" }.to_owned()
}

// Logs of messages that were deleted or edited.

const NO_TEXT: &str = "(No text content)";

fn logs(settings: &GuildSettings, event: MessageEvent) -> bool {
    let log = &settings.data.logging.messages;
    !log.destination.webhooks.is_empty() && log.events.contains(&event)
}

/// Whether a server leaves some members' messages out of the log.
fn has_member_exclusions(settings: &GuildSettings) -> bool {
    let log = &settings.data.logging.messages;
    !log.ignored_users.is_empty() || !log.ignored_roles.is_empty()
}

fn text_or(text: &str) -> &str {
    if text.is_empty() { NO_TEXT } else { text }
}

impl App {
    pub async fn log_deleted_message(
        &self,
        guild_id: GuildId,
        channel_id: ChannelId,
        id: MessageId,
    ) -> Result<(), Failure> {
        let settings = self.settings.guild(guild_id).await?;
        if !logs(&settings, MessageEvent::Delete) {
            return Ok(());
        }

        let message = self.messages.get(guild_id, id).await?;
        let author_id = message.as_ref().map(|message| message.author_id);
        let subject = Subject {
            user_id: author_id,
            is_bot: message.as_ref().is_some_and(|message| message.is_by_bot),
            channel_id: Some(channel_id),
            ..Subject::default()
        };
        if self.is_log_ignored(&settings, Category::Messages, subject) {
            return Ok(());
        }

        let replied = message.as_ref().and_then(|message| message.reference_id);
        let mut variables = message_variables(guild_id, channel_id, id);
        variables.extend(self.replied_variables(&settings, replied).await);
        let content = match &message {
            Some(message) => message.content.clone().unwrap_or_default(),
            None => {
                let why = self.messages.describe_missing(guild_id, id).await;
                why.to_owned()
            }
        };

        let urls = message
            .map(|message| message.attachment_urls.join("\n"))
            .unwrap_or_default();
        variables.extend(object!({
            "target_id": author_id.map_or_else(String::new, |id| id.to_string()),
            "target_mention": author_id
                .map_or_else(|| "Unknown author".to_owned(), |id| format!("<@{id}>")),
            "message_content": content,
            "message_content_short": text_or(&shorten(&content, SHORT_LENGTH)),
            "attachment_urls": urls,
            "attachment_urls_short": shorten(&urls, SHORT_LENGTH),
        }));
        self.send_event_log(&settings, Category::Messages, "message_delete", variables)
            .await;

        Ok(())
    }

    /// Stores a message's new text, and logs what it was.
    pub async fn log_edited_message(
        &self,
        guild_id: GuildId,
        message: &ReceivedMessage,
    ) -> Result<(), Failure> {
        let settings = self.settings.guild(guild_id).await?;
        let content = message.text().unwrap_or_default();
        let id = message.id;
        if !logs(&settings, MessageEvent::Update) {
            self.messages.update_content(guild_id, id, &content).await?;
            return Ok(());
        }

        let stored = self.messages.get(guild_id, id).await?;
        self.messages.update_content(guild_id, id, &content).await?;
        let before = stored
            .as_ref()
            .map(|stored| stored.content.clone().unwrap_or_default());
        if before.as_ref() == Some(&content) {
            return Ok(());
        }

        let author_id = message.author.id;
        let subject = Subject {
            user_id: Some(author_id),
            is_bot: message.is_by_bot(),
            channel_id: Some(message.channel_id),
            ..Subject::default()
        };
        if self.is_log_ignored(&settings, Category::Messages, subject) {
            return Ok(());
        }

        let replied = stored
            .and_then(|stored| stored.reference_id)
            .or_else(|| message.reference_id());
        let mut variables = message_variables(guild_id, message.channel_id, id);
        variables.extend(self.replied_variables(&settings, replied).await);
        let before = match before {
            Some(before) => before,
            None => {
                let why = self.messages.describe_missing(guild_id, id).await;
                why.to_owned()
            }
        };

        let urls = message.attachment_urls().join("\n");
        variables.extend(object!({
            "target_id": author_id,
            "target_mention": format!("<@{author_id}>"),
            "before": before,
            "before_short": text_or(&shorten(&before, SHORT_LENGTH)),
            "after": content,
            "after_short": shorten(text_or(&content), SHORT_LENGTH),
            "attachment_urls": urls,
            "attachment_urls_short": shorten(&urls, SHORT_LENGTH),
        }));
        self.send_event_log(&settings, Category::Messages, "message_update", variables)
            .await;

        Ok(())
    }

    /// Logs messages that something other than Repaint deleted together.
    pub async fn log_deleted_messages(
        self: &Arc<Self>,
        guild_id: GuildId,
        channel_id: ChannelId,
        ids: &[MessageId],
    ) -> Result<(), Failure> {
        let settings = self.settings.guild(guild_id).await?;
        if !logs(&settings, MessageEvent::BulkDelete)
            || self.is_channel_ignored(&settings, channel_id)
        {
            return Ok(());
        }

        let mut messages = self.messages.get_many(guild_id, ids).await?;
        messages.retain(|message| {
            message.channel_id == channel_id && !self.is_author_ignored(&settings, message)
        });

        // Whose the others were isn't known, so they may be ones to leave out.
        let has_exclusions = has_member_exclusions(&settings);
        let count = if has_exclusions {
            messages.len()
        } else {
            ids.len()
        };
        if count == 0 {
            return Ok(());
        }

        let new = NewTranscript {
            channel_id: Some(channel_id),
            title: "Messages deleted",
            messages: &messages,
            has_replied: !has_exclusions,
        };

        let operation = "Create a bulk-delete transcript.";
        let url = self.transcript(&settings, new, operation).await;
        self.send_bulk_log(
            &settings,
            channel_id,
            count,
            url.unwrap_or_default().as_deref(),
        )
        .await;

        Ok(())
    }

    /// Logs messages that Repaint deleted.
    pub async fn log_purge(
        &self,
        settings: &GuildSettings,
        channel_id: ChannelId,
        purged: &Purged,
        transcript: Option<&str>,
    ) -> Result<(), Failure> {
        if let [id] = *purged.ids {
            return self.log_deleted_message(settings.id, channel_id, id).await;
        }
        if purged.ids.is_empty()
            || !logs(settings, MessageEvent::BulkDelete)
            || self.is_channel_ignored(settings, channel_id)
        {
            return Ok(());
        }
        if !has_member_exclusions(settings) {
            self.send_bulk_log(settings, channel_id, purged.ids.len(), transcript)
                .await;
            return Ok(());
        }

        let shown: Vec<_> = purged
            .messages
            .iter()
            .filter(|message| !self.is_author_ignored(settings, message))
            .collect();
        if shown.is_empty() {
            return Ok(());
        }

        // The transcript is only linked when it shows nobody who's left out of the log.
        let mut is_shareable = shown.len() == purged.messages.len();
        if is_shareable && transcript.is_some() {
            let replied: Vec<_> = shown
                .iter()
                .filter_map(|message| message.reference_id)
                .collect();
            if !replied.is_empty() {
                let replied = self.messages.get_many(settings.id, &replied).await?;
                is_shareable = !replied.iter().any(|message| {
                    message.channel_id == channel_id && self.is_author_ignored(settings, message)
                });
            }
        }

        let transcript = transcript.filter(|_| is_shareable);
        self.send_bulk_log(settings, channel_id, shown.len(), transcript)
            .await;

        Ok(())
    }

    async fn send_bulk_log(
        &self,
        settings: &GuildSettings,
        channel_id: ChannelId,
        count: usize,
        transcript: Option<&str>,
    ) {
        let variables = object!({
            "channel_id": channel_id,
            "channel_mention": format!("<#{channel_id}>"),
            "count": count.to_string(),
            "transcript_url": transcript.unwrap_or_default(),
        });

        let event = "message_bulk_delete";
        self.send_event_log(settings, Category::Messages, event, variables)
            .await;
    }

    fn is_channel_ignored(&self, settings: &GuildSettings, channel_id: ChannelId) -> bool {
        let subject = Subject {
            channel_id: Some(channel_id),
            ..Subject::default()
        };
        self.is_log_ignored(settings, Category::Messages, subject)
    }

    fn is_author_ignored(&self, settings: &GuildSettings, message: &Message) -> bool {
        let subject = Subject {
            user_id: Some(message.author_id),
            channel_id: Some(message.channel_id),
            ..Subject::default()
        };
        self.is_log_ignored(settings, Category::Messages, subject)
    }

    /// Describes the message that one replied to, unless the log leaves it out.
    async fn replied_variables(&self, settings: &GuildSettings, id: Option<MessageId>) -> Object {
        let found = match id {
            Some(id) => self.messages.get(settings.id, id).await,
            None => Ok(None),
        };
        let message = found.unwrap_or_else(|error| {
            let place = Place::server(settings.id);
            self.report(&error.into(), "Load a message log reference.", place);
            None
        });
        let message = message.filter(|message| !self.is_author_ignored(settings, message));
        let Some(message) = message else {
            return object!({
                "has_reference": false,
                "reference_id": "",
                "reference_author_id": "",
                "reference_author_mention": "",
                "reference_channel_id": "",
                "reference_channel_mention": "",
                "reference_content": "",
                "reference_content_short": "",
                "reference_attachment_urls": "",
                "reference_attachment_urls_short": "",
                "reference_url": "",
                "reference_created_at": "",
            });
        };

        let content = message.content.unwrap_or_default();
        let urls = message.attachment_urls.join("\n");

        object!({
            "has_reference": true,
            "reference_id": message.id,
            "reference_author_id": message.author_id,
            "reference_author_mention": format!("<@{}>", message.author_id),
            "reference_channel_id": message.channel_id,
            "reference_channel_mention": format!("<#{}>", message.channel_id),
            "reference_content_short": shorten(text_or(&content), SHORT_LENGTH),
            "reference_content": content,
            "reference_attachment_urls_short": shorten(&urls, SHORT_LENGTH),
            "reference_attachment_urls": urls,
            "reference_url": message_url(settings.id, message.channel_id, message.id),
            "reference_created_at": iso(message.created_at),
        })
    }
}

/// Gets a message's link.
pub fn message_url(guild_id: GuildId, channel_id: ChannelId, id: MessageId) -> String {
    format!("https://discord.com/channels/{guild_id}/{channel_id}/{id}")
}

fn message_variables(guild_id: GuildId, channel_id: ChannelId, id: MessageId) -> Object {
    object!({
        "message_id": id,
        "channel_id": channel_id,
        "channel_mention": format!("<#{channel_id}>"),
        "message_url": message_url(guild_id, channel_id, id),
    })
}

// Logs of members who join, leave or change.

impl App {
    pub async fn log_member(
        &self,
        event: MemberEvent,
        guild_id: GuildId,
        user_id: UserId,
        changed: &Changed<Member>,
    ) -> Result<(), Failure> {
        let settings = self.settings.guild(guild_id).await?;
        let log = &settings.data.logging.members;
        if log.destination.webhooks.is_empty() || !log.events.contains(&event) {
            return Ok(());
        }

        let (before, member) = match event {
            MemberEvent::Leave => (None, changed.before.as_deref()),
            _ => (changed.before.as_deref(), changed.after.as_deref()),
        };
        let user = member.map(|member| member.user.clone());
        let user = user.or_else(|| self.cache.user(user_id));
        let roles: Vec<_> = member
            .into_iter()
            .chain(before)
            .flat_map(|member| member.roles.iter().copied())
            .collect();
        let subject = Subject {
            user_id: Some(user_id),
            is_bot: user.as_ref().is_some_and(|user| user.bot),
            roles: Some(&roles),
            ..Subject::default()
        };
        if self.is_log_ignored(&settings, Category::Members, subject) {
            return Ok(());
        }

        let name = match (member, &user) {
            (Some(member), _) => member.display_name(),
            (None, Some(user)) => user.display_name(),
            (None, None) => "Unknown member",
        };
        let avatar = match (member, &user) {
            (Some(member), _) => media::member_avatar(guild_id, member),
            (None, Some(user)) => media::avatar(user),
            (None, None) => String::new(),
        };
        let joined = member.and_then(|member| member.joined_at);
        let roles = member
            .map(|member| mentions(member, " "))
            .unwrap_or_default();
        let mut variables = object!({
            "target_name": name,
            "target_avatar_url": avatar,
            "account_created_timestamp": (created_at(user_id) / 1_000).to_string(),
            "joined_timestamp": joined.map_or_else(String::new, |at| at.as_secs().to_string()),
            "member_roles": shorten(&roles, SHORT_LENGTH),
            "target_id": user_id,
            "target_mention": format!("<@{user_id}>"),
        });

        let event = match event {
            MemberEvent::Join => "member_join",
            MemberEvent::Leave => "member_leave",
            MemberEvent::Update => {
                let before = before.map(member_values);
                let after = member.map(member_values);
                if before.is_none() || after.is_none() || before == after {
                    return Ok(());
                }
                variables.extend(change_variables(before.as_ref(), after.as_ref()));
                "member_update"
            }
        };

        self.send_event_log(&settings, Category::Members, event, variables)
            .await;

        Ok(())
    }
}

fn mentions(member: &Member, separator: &str) -> String {
    let roles = member.roles.iter().map(|id| format!("<@&{id}>"));
    roles.collect::<Vec<_>>().join(separator)
}

fn member_values(member: &Member) -> Values {
    let mut roles = member.roles.to_vec();

    // By their text, as the TypeScript version did.
    roles.sort_unstable_by_key(ToString::to_string);
    let roles: Vec<_> = roles.iter().map(|id| format!("<@&{id}>")).collect();

    vec![
        (
            "Nickname",
            member.nick.as_deref().unwrap_or("None").to_owned(),
        ),
        (
            "Roles",
            if roles.is_empty() {
                "None".to_owned()
            } else {
                roles.join(", ")
            },
        ),
    ]
}

// Logs of roles.

/// What Discord's own library calls each permission, by its bit. Two of them have an older name
/// too, which logs show as well.
const PERMISSIONS: [(u32, &str); 53] = [
    (0, "CreateInstantInvite"),
    (1, "KickMembers"),
    (2, "BanMembers"),
    (3, "Administrator"),
    (4, "ManageChannels"),
    (5, "ManageGuild"),
    (6, "AddReactions"),
    (7, "ViewAuditLog"),
    (8, "PrioritySpeaker"),
    (9, "Stream"),
    (10, "ViewChannel"),
    (11, "SendMessages"),
    (12, "SendTTSMessages"),
    (13, "ManageMessages"),
    (14, "EmbedLinks"),
    (15, "AttachFiles"),
    (16, "ReadMessageHistory"),
    (17, "MentionEveryone"),
    (18, "UseExternalEmojis"),
    (19, "ViewGuildInsights"),
    (20, "Connect"),
    (21, "Speak"),
    (22, "MuteMembers"),
    (23, "DeafenMembers"),
    (24, "MoveMembers"),
    (25, "UseVAD"),
    (26, "ChangeNickname"),
    (27, "ManageNicknames"),
    (28, "ManageRoles"),
    (29, "ManageWebhooks"),
    (30, "ManageEmojisAndStickers"),
    (30, "ManageGuildExpressions"),
    (31, "UseApplicationCommands"),
    (32, "RequestToSpeak"),
    (33, "ManageEvents"),
    (34, "ManageThreads"),
    (35, "CreatePublicThreads"),
    (36, "CreatePrivateThreads"),
    (37, "UseExternalStickers"),
    (38, "SendMessagesInThreads"),
    (39, "UseEmbeddedActivities"),
    (40, "ModerateMembers"),
    (41, "ViewCreatorMonetizationAnalytics"),
    (42, "UseSoundboard"),
    (43, "CreateGuildExpressions"),
    (44, "CreateEvents"),
    (45, "UseExternalSounds"),
    (46, "SendVoiceMessages"),
    (48, "SetVoiceChannelStatus"),
    (49, "SendPolls"),
    (50, "UseExternalApps"),
    (51, "PinMessages"),
    (52, "BypassSlowmode"),
];

impl App {
    pub async fn log_role(
        &self,
        event: ServerEvent,
        guild_id: GuildId,
        role_id: RoleId,
        changed: &Changed<Role>,
    ) -> Result<(), Failure> {
        let settings = self.settings.guild(guild_id).await?;
        let log = &settings.data.logging.roles;
        if log.destination.webhooks.is_empty()
            || !log.events.contains(&event)
            || names(&log.ignored_roles, role_id)
        {
            return Ok(());
        }

        let is_deleted = event == ServerEvent::Delete;
        let role = if is_deleted {
            &changed.before
        } else {
            &changed.after
        };
        let now = role.as_deref().map(role_values);
        let name = role.as_ref().map_or("Unknown role", |role| &role.name);
        let mut variables = object!({
            "target_name": name,
            "target_id": role_id,
            "target_mention": format!("<@&{role_id}>"),
        });
        if event == ServerEvent::Update {
            let before = changed.before.as_deref().map(role_values);
            if before.is_none() || now.is_none() || before == now {
                return Ok(());
            }
            variables.extend(change_variables(before.as_ref(), now.as_ref()));
        } else {
            let text = describe(now.as_ref());
            let side = if is_deleted { "before" } else { "after" };
            let short = shorten(&text, SHORT_LENGTH);
            variables.insert(format!("{side}_short"), short.into());
            variables.insert(side.to_owned(), text.into());
        }

        let event = match event {
            ServerEvent::Create => "role_create",
            ServerEvent::Update => "role_update",
            ServerEvent::Delete => "role_delete",
        };
        self.send_event_log(&settings, Category::Roles, event, variables)
            .await;

        Ok(())
    }
}

pub fn role_values(role: &Role) -> Values {
    let bits = role.permissions.bits();
    let has = |(bit, _): &&(u32, &str)| bits & (1 << bit) != 0;
    let permissions: Vec<_> = PERMISSIONS
        .iter()
        .filter(has)
        .map(|(_, name)| *name)
        .collect();
    let color = |color: Option<u32>| {
        color.map_or_else(|| "None".to_owned(), |color| format!("#{color:06x}"))
    };
    let colors = &role.colors;
    let icon = role.icon.as_deref().or(role.unicode_emoji.as_deref());

    vec![
        ("Name", role.name.to_string()),
        (
            "Permissions",
            if permissions.is_empty() {
                "None".to_owned()
            } else {
                permissions.join(", ")
            },
        ),
        (
            "Colors",
            format!(
                "primary: {}, secondary: {}, tertiary: {}",
                color(Some(colors.primary)),
                color(colors.secondary),
                color(colors.tertiary)
            ),
        ),
        ("Shown separately", yes_or_no(role.hoist)),
        ("Mentionable", yes_or_no(role.mentionable)),
        ("Icon", icon.unwrap_or("None").to_owned()),
    ]
}

// Logs of channels and threads.

/// What's logged when Repaint can't see a channel, for which Discord makes up a name and settings.
const HIDDEN_NAME: &str = "a channel Repaint can't see";
const HIDDEN_SETTINGS: &str = "Repaint couldn't see this channel, so its settings aren't known.";

impl App {
    pub async fn log_channel(
        &self,
        event: ServerEvent,
        guild_id: GuildId,
        changed: &Changed<Channel>,
    ) -> Result<(), Failure> {
        let is_deleted = event == ServerEvent::Delete;
        let (before, channel) = if is_deleted {
            (None, changed.before.as_deref())
        } else {
            (changed.before.as_deref(), changed.after.as_deref())
        };
        let Some(channel) = channel else {
            return Ok(());
        };

        let settings = self.settings.guild(guild_id).await?;
        let log = &settings.data.logging.channels;
        if log.destination.webhooks.is_empty() || !log.events.contains(&event) {
            return Ok(());
        }

        let subject = Subject {
            channel_id: Some(channel.id),
            parent_id: channel.parent_id,
            ..Subject::default()
        };
        if self.is_log_ignored(&settings, Category::Channels, subject) {
            return Ok(());
        }

        // Nothing can be compared with made-up settings, as when Repaint loses sight of a channel.
        // That it was created or deleted is still worth a log.
        let is_hidden = channel.is_hidden();
        let is_update = event == ServerEvent::Update;
        if is_update && (is_hidden || before.is_some_and(Channel::is_hidden)) {
            return Ok(());
        }

        let before = before.map(channel_values);
        let now = channel_values(channel);
        if is_update && before.as_ref().is_none_or(|before| *before == now) {
            return Ok(());
        }

        let mention = format!("<#{}>", channel.id);
        let name = channel.name.as_deref().unwrap_or("Unknown channel");
        let mut variables = object!({
            "target_name": if is_hidden { HIDDEN_NAME } else { name },
            "target_id": channel.id,
            "target_mention": mention,
            "channel_id": channel.id,
            "channel_mention": mention,
        });

        if is_update {
            variables.extend(change_variables(before.as_ref(), Some(&now)));
        } else {
            let text = if is_hidden {
                HIDDEN_SETTINGS.to_owned()
            } else {
                describe(Some(&now))
            };
            let side = if is_deleted { "before" } else { "after" };
            let short = shorten(&text, SHORT_LENGTH);
            variables.insert(format!("{side}_short"), short.into());
            variables.insert(side.to_owned(), text.into());
        }

        let event = match event {
            ServerEvent::Create => "channel_create",
            ServerEvent::Update => "channel_update",
            ServerEvent::Delete => "channel_delete",
        };
        self.send_event_log(&settings, Category::Channels, event, variables)
            .await;

        Ok(())
    }
}

/// Lists the settings that channels of its type have.
pub fn channel_values(channel: &Channel) -> Values {
    use ChannelType::{
        GuildAnnouncement, GuildCategory, GuildForum, GuildMedia, GuildStageVoice, GuildText,
        GuildVoice,
    };
    let kind = channel.kind;
    let is_thread = channel.is_thread();
    let is_forum = matches!(kind, GuildForum | GuildMedia);
    let is_voice = matches!(kind, GuildVoice | GuildStageVoice);
    let or_none = |text: Option<&str>| match text {
        Some(text) if !text.is_empty() => text.to_owned(),
        _ => "None".to_owned(),
    };
    let number = |value: Option<u32>| format_number(value.unwrap_or_default().into());

    let parent = channel.parent_id.map(|id| format!("<#{id}>"));
    let mut values = vec![
        ("Name", or_none(channel.name.as_deref())),
        ("Type", type_name(kind)),
        ("Parent channel", or_none(parent.as_deref())),
    ];
    if is_forum || matches!(kind, GuildText | GuildAnnouncement) {
        values.push(("Topic", or_none(channel.topic.as_deref())));
    }

    if !is_thread {
        values.push(("Age restricted", yes_or_no(channel.nsfw)));
    }

    if kind != GuildCategory {
        let slowmode = number(channel.rate_limit_per_user);
        values.push(("Slowmode (seconds)", slowmode));
    }

    if is_voice {
        values.push(("Bitrate", number(channel.bitrate)));
        values.push(("User limit", number(channel.user_limit)));
    }

    if !is_thread {
        let overwrites: Vec<_> = channel
            .permission_overwrites
            .iter()
            .map(|overwrite| {
                let allow = overwrite.allow.bits();
                let deny = overwrite.deny.bits();
                let own = json!({
                    "id": overwrite.id,
                    "type": overwrite.kind,
                    "allow": allow.to_string(),
                    "deny": deny.to_string(),
                });

                json!([overwrite.id, own])
            })
            .collect();

        values.push(("Permission overwrites", json!(overwrites).to_string()));
    }

    if let Some(thread) = channel.thread_metadata.as_deref().filter(|_| is_thread) {
        let time = |text: &str| text.parse::<jiff::Timestamp>().ok().map(iso);
        let created = thread.create_timestamp.as_deref();
        let settings = json!({
            "archived": thread.archived,
            "archiveTimestamp": thread.archive_timestamp,
            "archivedAt": time(&thread.archive_timestamp),
            "autoArchiveDuration": thread.auto_archive_duration,
            "createTimestamp": created,
            "createdAt": created.and_then(time),
            "invitable": thread.invitable,
            "locked": thread.locked,
        });

        values.push(("Thread settings", settings.to_string()));
    }

    if is_forum {
        let tags: Vec<_> = channel
            .available_tags
            .iter()
            .map(|tag| {
                let name = tag.emoji_name.as_deref();
                let emoji = match tag.emoji_id {
                    Some(id) => Some(format!("<:{}:{id}>", name.unwrap_or("_"))),
                    None => name.map(str::to_owned),
                };
                json!({
                    "id": tag.id,
                    "name": tag.name,
                    "moderated": tag.moderated,
                    "emojiId": tag.emoji_id,
                    "emojiName": name,
                    "emoji": emoji,
                })
            })
            .collect();

        values.push(("Tags", json!(tags).to_string()));
        let reaction = channel
            .default_reaction_emoji
            .as_ref()
            .map(|emoji| json!({ "id": emoji.emoji_id, "name": emoji.emoji_name }).to_string());
        values.push(("Default reaction", or_none(reaction.as_deref())));
    }

    values
}

fn type_name(kind: ChannelType) -> String {
    let name = match kind {
        ChannelType::GuildText => "Guild Text",
        ChannelType::GuildVoice => "Guild Voice",
        ChannelType::GuildCategory => "Guild Category",
        ChannelType::GuildAnnouncement => "Guild News",
        ChannelType::GuildStageVoice => "Guild Stage Voice",
        ChannelType::GuildForum => "Guild Forum",
        ChannelType::GuildMedia => "Guild Media",
        ChannelType::GuildDirectory => "Guild Directory",
        ChannelType::AnnouncementThread => "Guild News Thread",
        ChannelType::PublicThread => "Guild Public Thread",
        ChannelType::PrivateThread => "Guild Private Thread",
        _ => return u8::from(kind).to_string(),
    };

    name.to_owned()
}
