//! Where each kind of thing is logged, and what's left out.

use crate::actions::is_unique_by;
use crate::rules::{Rule, choices, id, ids, list, settings, switch, url};

/// The most channels one kind of log can go to.
pub const MAX_LOG_CHANNELS: usize = 5;

settings! {
    /// A webhook Repaint posts through. The dashboard never sees its URL.
    pub struct Webhook {
        /// The full URL, including its token.
        pub url: String = url(),
        /// The channel it's in.
        pub channel_id: String = id(),
    }

    /// Where one kind of log goes.
    pub struct Destination {
        /// Every log is sent to each. With none, the log is off.
        pub webhooks: Vec<Webhook> = list(Webhook::rule())
            .at_most(MAX_LOG_CHANNELS)
            .refine(
                |webhooks| is_unique_by(webhooks, "channel_id"),
                "Each channel can only be picked once.",
            )
            .or_empty(),
    }

    pub struct InfractionLog {
        pub ..destination: Destination,
        pub ignored_users: Vec<String> = ignored(),
        pub ignored_roles: Vec<String> = ignored(),
    }

    pub struct EvidenceLog {
        pub ..destination: Destination,
        /// Whether evidence is logged even when the infraction's own log was edited to show it.
        pub always_send: bool = switch(false),
    }

    pub struct QuickActionLog {
        pub ..destination: Destination,
        /// Channels and categories left out, with everything in them.
        pub ignored_channels: Vec<String> = ignored(),
        pub ignored_users: Vec<String> = ignored(),
        pub ignored_roles: Vec<String> = ignored(),
    }

    pub struct MessageLog {
        pub ..destination: Destination,
        pub events: Vec<MessageEvent> = list(MessageEvent::rule()).default(MessageEvent::ALL),
        /// Whether bots' and webhooks' messages are left out.
        pub ignore_bots: bool = switch(false),
        pub ignored_channels: Vec<String> = ignored(),
        pub ignored_users: Vec<String> = ignored(),
        pub ignored_roles: Vec<String> = ignored(),
    }

    pub struct MemberLog {
        pub ..destination: Destination,
        pub events: Vec<MemberEvent> = list(MemberEvent::rule()).default(MemberEvent::ALL),
        pub ignore_bots: bool = switch(false),
        pub ignored_users: Vec<String> = ignored(),
        pub ignored_roles: Vec<String> = ignored(),
    }

    pub struct ChannelLog {
        pub ..destination: Destination,
        pub events: Vec<ServerEvent> = list(ServerEvent::rule()).default(ServerEvent::ALL),
        pub ignored_channels: Vec<String> = ignored(),
    }

    pub struct RoleLog {
        pub ..destination: Destination,
        pub events: Vec<ServerEvent> = list(ServerEvent::rule()).default(ServerEvent::ALL),
        pub ignored_roles: Vec<String> = ignored(),
    }

    pub struct Logging {
        /// Where Alert actions post, for Repaint's rules and Discord's.
        pub automod: Destination = Destination::rule().filled(),
        pub infractions: InfractionLog = InfractionLog::rule().filled(),
        /// When it's off, evidence that couldn't be shown by editing the infraction's log is
        /// logged with infractions.
        pub evidence: EvidenceLog = EvidenceLog::rule().filled(),
        pub quick_mutes: QuickActionLog = QuickActionLog::rule().filled(),
        pub quick_purges: QuickActionLog = QuickActionLog::rule().filled(),
        /// What moderators see after a quick mute: how it went, the purged messages as a file,
        /// and why one couldn't run.
        pub quick_mute_results: Destination = Destination::rule().filled(),
        pub quick_purge_results: Destination = Destination::rule().filled(),
        /// Reports once they're closed, by a reviewer or by Repaint.
        pub reports: Destination = Destination::rule().filled(),
        /// Ban requests once they're closed, by a reviewer or by Repaint.
        pub ban_requests: Destination = Destination::rule().filled(),
        /// Tells requesters how their ban request went. When it's off, that's posted in the
        /// review channel.
        pub ban_request_results: Destination = Destination::rule().filled(),
        pub messages: MessageLog = MessageLog::rule().filled(),
        pub members: MemberLog = MemberLog::rule().filled(),
        pub channels: ChannelLog = ChannelLog::rule().filled(),
        pub join_protection: Destination = Destination::rule().filled(),
        pub name_filter: Destination = Destination::rule().filled(),
        /// AI Auto Moderation's cases, which never hold flagged content.
        pub detection: Destination = Destination::rule().filled(),
        pub roles: RoleLog = RoleLog::rule().filled(),
    }
}

choices! {
    pub enum MessageEvent {
        Delete,
        Update,
        BulkDelete,
    }

    pub enum MemberEvent {
        Join,
        Leave,
        Update,
    }

    pub enum ServerEvent {
        Create,
        Update,
        Delete,
    }
}

fn ignored() -> Rule {
    ids().at_most(500).or_empty()
}
