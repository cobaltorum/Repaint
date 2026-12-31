//! Servers' logs, which go to the channels they chose for each kind.

mod changes;
mod channels;
mod members;
pub mod messages;
mod roles;
#[cfg(test)]
mod tests;

use repaint_config::logging::{Logging, Webhook as SavedWebhook};
use repaint_responses::{Object, Rendered, RenderedText};

use crate::{
    app::App,
    discord::{File, Webhook, WebhookMessage},
    error_log::{Problem, Report},
    handling::{Failure, Place},
    ids::{ChannelId, GuildId, RoleId, UserId},
    settings::GuildSettings,
};
pub use messages::message_url;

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
