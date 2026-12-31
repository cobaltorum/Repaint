//! The kinds of signal Repaint sends itself, and how each counts unless a server changes it.

use serde::Serialize;

use super::CUSTOM_KIND_PREFIX;
use super::risk::RiskCheck;
use crate::rules::choices;

choices! {
    /// Where a signal comes from.
    pub enum Source {
        /// Content Analysis.
        Content,
        /// Risk Analysis.
        Risk,
        /// A member's report, or a moderator's flag.
        Report,
        /// Another app, through the Plugin API.
        Plugin,
    }

    /// What a signal or case is about.
    pub enum SubjectKind {
        Member,
        Message,
        Channel,
        Server,
    }
}

#[derive(Clone, Debug, Serialize)]
pub struct SignalKind {
    pub kind: &'static str,
    /// The only source that can send it.
    pub source: Source,
    /// The name people see.
    pub label: &'static str,
    pub subjects: &'static [SubjectKind],
    /// What one signal adds to a score.
    pub weight: i64,
    /// How long one counts, in milliseconds.
    #[serde(rename = "expiresAfterMs")]
    pub expires_after: i64,
}

const HOUR: i64 = 3_600_000;

const fn content(
    kind: &'static str,
    label: &'static str,
    subjects: &'static [SubjectKind],
) -> SignalKind {
    SignalKind {
        kind,
        source: Source::Content,
        label,
        subjects,
        weight: 100,
        expires_after: 24 * HOUR,
    }
}

/// What OpenAI finds while it stands in for Jev. It only knows its own categories, so its results
/// can't count as custom signals.
pub const MODERATION_FALLBACK: SignalKind = content(
    "repaint.content.openai",
    "OpenAI moderation, while Jev is unavailable",
    &[SubjectKind::Message, SubjectKind::Member],
);

/// A blocked term spelled to get past a word filter.
pub const FILTER_BYPASS: SignalKind = content(
    "repaint.content.filter_bypass",
    "Filter bypass",
    &[SubjectKind::Message, SubjectKind::Member],
);

/// What OpenAI sees in an image that Jev couldn't check.
pub const IMAGE_BACKUP: SignalKind = content(
    "repaint.content.image_backup",
    "Backup image check",
    &[SubjectKind::Message],
);

/// An image that neither could check.
pub const IMAGE_UNCHECKED: SignalKind = content(
    "repaint.content.image_unchecked",
    "Image that couldn't be checked",
    &[SubjectKind::Message],
);

/// Content Analysis's own kinds, besides a server's custom signals.
pub const CONTENT_KINDS: [SignalKind; 4] = [
    MODERATION_FALLBACK,
    FILTER_BYPASS,
    IMAGE_BACKUP,
    IMAGE_UNCHECKED,
];

/// A member's report of a message.
pub const MESSAGE_REPORT: SignalKind = SignalKind {
    kind: "repaint.report.message",
    source: Source::Report,
    label: "Member reports",
    subjects: &[SubjectKind::Message],
    weight: 40,
    expires_after: 24 * HOUR,
};

/// A moderator's flag. It only reaches the flow they choose, where its case waits for review.
pub const MODERATOR_FLAG: SignalKind = SignalKind {
    kind: "repaint.report.moderator_flag",
    source: Source::Report,
    label: "Moderator's flag",
    subjects: &[SubjectKind::Member, SubjectKind::Message],
    weight: 100,
    expires_after: 7 * 24 * HOUR,
};

pub const REPORT_KINDS: [SignalKind; 2] = [MESSAGE_REPORT, MODERATOR_FLAG];

macro_rules! risk_kinds {
    ($($check:ident: $label:literal, $subject:ident, $weight:literal, $hours:literal;)*) => {
        /// Risk Analysis's kinds, in the order the settings list them.
        pub const RISK_KINDS: &[(RiskCheck, SignalKind)] = &[$((
            RiskCheck::$check,
            SignalKind {
                kind: RiskCheck::$check.kind(),
                source: Source::Risk,
                label: $label,
                subjects: &[SubjectKind::$subject],
                weight: $weight,
                expires_after: $hours * HOUR,
            },
        ),)*];
    };
}

risk_kinds! {
    YoungAccount: "Young account", Member, 25, 24;
    BannedName: "Name like a banned member", Member, 40, 24;
    QuickReturn: "Back soon after a kick or ban", Member, 30, 24;
    LinkedBanned: "Linked to a banned account", Member, 80, 168;
    JoinWave: "Join wave", Server, 60, 1;
    CopyPaste: "Copied messages from new members", Member, 60, 24;
    MassMention: "Mass mention", Message, 40, 24;
    ChannelSpike: "Channel spike", Channel, 40, 1;
    FlagSurge: "Flag surge", Channel, 60, 1;
    HostileChannel: "Channel turning hostile", Channel, 40, 1;
    NameRule: "Name filter match", Member, 40, 24;
    JoinScreen: "Join protection catch", Member, 25, 24;
}

/// The kind of a custom signal's results.
pub fn custom_kind(id: &str) -> String {
    format!("{CUSTOM_KIND_PREFIX}{id}")
}
