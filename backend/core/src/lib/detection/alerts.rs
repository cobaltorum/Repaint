//! Case alerts: what they say, where they're posted, and how they're kept up to date.

use std::{collections::HashMap, sync::Arc, time::Duration};

use diesel::{
    BoolExpressionMethods, ExpressionMethods, JoinOnDsl, NullableExpressionMethods,
    OptionalExtension, QueryDsl, QueryableByName, Selectable, SelectableHelper, sql_query,
    sql_types::{Bool, Integer, Nullable, Text},
};
use diesel_async::RunQueryDsl;
use jiff::Timestamp;
use repaint_config::{detection::MentionAgain, guild};
use repaint_database::tables::{
    DetectionActionStatus, DetectionActionType, DetectionActorType, DetectionCaseEventType,
    DetectionCaseStatus, DetectionGapReason, DetectionSubjectType, DetectionUndoStatus,
    MessageDeletionSource, detection_alert, detection_alert_pause, detection_case_event,
    detection_case_signal, detection_gap, detection_signal,
};
use repaint_responses::{Object, Rendered};
use repaint_text::{is_whitespace, length};
use serde_json::{Value, json};
use tokio::time::Instant;

use super::{
    Case,
    actions::{CASE_WORK, MESSAGES_DELETED, MISSING_PERMISSIONS, Outcome, is_forbidden},
    skips::{self, MESSAGE_TEXT},
    store::{Action, StoredSignal, is_withheld},
};
use crate::{
    app::App,
    lib::{
        discord::{DiscordError, Webhook},
        error_log::{Problem, Report},
        handling::{Failure, Place},
        logging::{Category, message_url},
        reports::describe_deleter,
        settings::GuildSettings,
        utils::{ChannelId, GuildId, MessageId, UserId, cut, lock},
        variables::{object, seconds},
    },
};

// What cases, gaps and actions are called.

pub fn status_text(status: DetectionCaseStatus) -> &'static str {
    match status {
        DetectionCaseStatus::Open => "Waiting for review",
        DetectionCaseStatus::AutoResolved => "Handled automatically",
        DetectionCaseStatus::Confirmed => "Confirmed",
        DetectionCaseStatus::Dismissed => "False positive",
        DetectionCaseStatus::Expired => "Expired",
    }
}

fn input_name(input: &str) -> Option<&'static str> {
    Some(match input {
        "message_text" => "The message",
        "account_text" => "Names and tag",
        "account_images" => "Profile pictures",
        "message_media" => "Images and files",
        "content_screen" => "The content screen",
        "custom_signals" => "Custom signals",
        "filter_bypass" => "Filter bypass",
        "blocked_terms" => "Some blocked terms",
        "automod_rules" => "AutoMod rules",
        "dictionaries" => "Dictionaries",
        "openai_fallback" => "OpenAI's check",
        "evidence_content" => "The flagged text",
        "flow_conditions" => "A flow's conditions",
        "scan_conditions" => "Some scan checks",
        "server_media" => "Images and files, with no alert channel",
        _ => return None,
    })
}

fn gap_reason(reason: DetectionGapReason) -> &'static str {
    match reason {
        DetectionGapReason::Unavailable => "unavailable",
        DetectionGapReason::Timeout => "timed out",
        DetectionGapReason::Failed => "failed",
        DetectionGapReason::OverBudget => "over the scan budget",
        DetectionGapReason::Unsupported => "not supported",
        DetectionGapReason::MissingPermission => "missing permission",
        DetectionGapReason::StorageFull => "storage full",
        DetectionGapReason::Conditional => "left out by a condition",
        DetectionGapReason::NotEscalated => "not passed on by OpenAI's check",
        DetectionGapReason::SampledOut => "left out by sampling",
    }
}

/// Describes something that couldn't be checked.
pub fn describe_gap(input: &str, reason: DetectionGapReason) -> String {
    let name = match input_name(input) {
        Some(name) => name.to_owned(),
        None => gap_input(input),
    };
    format!("{name}: {}", gap_reason(reason))
}

/// Names what a custom signal or plugin app would have checked.
fn gap_input(input: &str) -> String {
    if let Some(name) = input.strip_prefix("custom_signal:") {
        return format!("Custom signal {name}").trim().to_owned();
    }
    let Some(rest) = input.strip_prefix("plugin.") else {
        return input.trim().to_owned();
    };

    let own = if rest.starts_with("own.") { 4 } else { 0 };
    let is_name = |byte: &u8| byte.is_ascii_lowercase() || byte.is_ascii_digit() || *byte == b'_';
    let name = rest.as_bytes()[own..]
        .iter()
        .take_while(|byte| is_name(byte));
    let (app, left) = rest.split_at(own + name.count());
    let left = left.strip_prefix('.').unwrap_or(left);

    format!("Plugin app {app} {left}").trim().to_owned()
}

/// Says why an action didn't run.
pub fn describe_code(code: &str) -> &str {
    match code {
        MESSAGES_DELETED => "someone deleted the messages first",
        "scanning_off" => "content isn't being scanned",
        "signal_off" => "the custom signal is off or gone",
        "case_closed" => "the case had closed",
        "nothing_to_ask" => "no message it may ask about",
        "withheld_content" => "not everything could be shown",
        "not_all_shown" => "the moderator wasn't shown all of the case",
        "module_off" => "AI Auto Moderation was turned off",
        MISSING_PERMISSIONS => "missing permissions",
        "foreign_channel" => "the channel isn't this server's",
        "recently_punished" => "punished moments earlier",
        "immune" => "the member is immune",
        "member_left" => "the member left",
        "already_banned" => "already banned",
        "no_member" => "no member to punish",
        "nothing_to_delete" => "nothing left to delete",
        "interrupted" => "interrupted by a restart",
        "executor_error" => "unexpected error",
        code => code,
    }
}

/// Whether an action is one that people are told about.
pub fn is_shown(action: &Action) -> bool {
    matches!(
        action.type_,
        DetectionActionType::DeleteContent | DetectionActionType::Infraction
    )
}

pub fn action_name(action: &Action) -> String {
    match action.type_ {
        DetectionActionType::DeleteContent => "Delete messages".to_owned(),
        DetectionActionType::AskJev => "Ask Jev".to_owned(),
        DetectionActionType::Infraction => {
            let name = action.params["action"].as_str().unwrap_or("Punish");
            match action.params["duration"].as_str() {
                Some(duration) if !duration.is_empty() => format!("{name} for {duration}"),
                _ => name.to_owned(),
            }
        }
        kind => kind.name().to_owned(),
    }
}

pub fn action_state(action: &Action) -> String {
    describe_state(
        action.status,
        action.undo_status,
        action.error_code.as_deref(),
    )
}

/// Describes how an action and its undoing went.
pub fn describe_state(
    status: DetectionActionStatus,
    undo: Option<DetectionUndoStatus>,
    code: Option<&str>,
) -> String {
    let code = code.filter(|code| !code.is_empty());
    let why = code.map(describe_code);
    let because = why.map(|why| format!(": {why}")).unwrap_or_default();
    match undo {
        Some(DetectionUndoStatus::Succeeded) => return "undone".to_owned(),
        Some(DetectionUndoStatus::Failed) => return format!("couldn't be undone{because}"),
        _ => {}
    }

    // That's what the action would have done.
    if code == Some(MESSAGES_DELETED) {
        return "already done".to_owned();
    }

    match status {
        DetectionActionStatus::Proposed => "waiting for review".to_owned(),
        DetectionActionStatus::Pending => "queued".to_owned(),
        DetectionActionStatus::Running => "running".to_owned(),
        DetectionActionStatus::Succeeded => "done".to_owned(),
        DetectionActionStatus::Failed => format!("failed{because}"),
        DetectionActionStatus::Cancelled => match why {
            Some(why) => format!("skipped: {why}"),
            None => "cancelled".to_owned(),
        },
    }
}

/// What a case's history calls deletions that weren't made through Repaint.
pub const DELETED_OUTSIDE: &str = "deleted_outside";

/// Gets the messages that an entry of a case's history says were deleted.
pub fn deleted_ids(data: &Value) -> Vec<&str> {
    let action = data["action"].as_str();
    let is_deletion = matches!(action, Some("delete" | DELETED_OUTSIDE));
    let ids = data["message_ids"].as_array().filter(|_| is_deletion);
    ids.into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .collect()
}

/// Gets the addresses of a signal's files.
fn files(signal: &StoredSignal) -> impl Iterator<Item = &str> {
    let files = signal
        .content
        .as_ref()
        .and_then(|content| content["files"].as_array());
    files.into_iter().flatten().filter_map(Value::as_str)
}

/// Whether an address is one of Discord's own, so opening it tells nobody else.
pub fn is_discord_media(url: &str) -> bool {
    let Ok(url) = reqwest::Url::parse(url) else {
        return false;
    };

    let host = url.host_str().unwrap_or_default();
    let is_proxy = || {
        let number = host
            .strip_prefix("images-ext-")
            .and_then(|rest| rest.strip_suffix(".discordapp.net"));
        number.is_some_and(|number| {
            !number.is_empty() && number.bytes().all(|byte| byte.is_ascii_digit())
        })
    };

    url.scheme() == "https"
        && url.port().is_none()
        && url.username().is_empty()
        && url.password().is_none()
        && (matches!(host, "cdn.discordapp.com" | "media.discordapp.net") || is_proxy())
}

impl App {
    /// Names a kind of signal, with the app it comes from.
    pub fn kind_label(&self, settings: &GuildSettings, kind: &str) -> String {
        let detection = &settings.data.detection;
        let Some(known) = detection.known_kind(kind, &settings.plan.limits) else {
            return kind.to_owned();
        };
        match &known.app_id {
            Some(app) => format!("{} (via {})", known.label, self.app_name(settings, app)),
            None => known.label,
        }
    }

    pub fn app_name(&self, settings: &GuildSettings, id: &str) -> String {
        let own = &settings.data.detection.plugins.apps;
        let own = own.iter().find(|app| app.id == id);
        if let Some(name) = own.and_then(|app| app.name.as_ref()) {
            return format!("{name}, this server's app");
        }
        let registered = &self.detecting.plugins.apps;
        let registered = registered.iter().find(|app| app.id == id);
        registered.map_or_else(|| id.to_owned(), |app| app.name.clone())
    }
}

// Writing an alert.

/// The most signals an alert reads.
const MAX_SIGNALS: i64 = 200;

/// The most messages and profiles it quotes.
const MAX_MESSAGES: usize = 3;

/// The most files it shows.
const MAX_FILES: usize = 10;

/// The most characters it quotes of one message.
const MAX_QUOTED: usize = 300;

// The most characters each part takes.
const CONTENT_LENGTH: usize = 1_500;
const MEDIA_LENGTH: usize = 1_000;
const SIGNALS_LENGTH: usize = 500;
const ACTIONS_LENGTH: usize = 600;
const DELETIONS_LENGTH: usize = 400;
const GAPS_LENGTH: usize = 400;

/// An alert's variables, and whether flagged content is among them.
pub struct BuiltAlert {
    pub variables: Object,
    shows_content: bool,
}

type About<'s> = (&'s str, Vec<&'s StoredSignal>);

/// Groups signals by what they're about.
fn grouped<'s>(
    signals: &'s [StoredSignal],
    belongs: impl Fn(&StoredSignal) -> bool,
) -> Vec<About<'s>> {
    let mut groups: Vec<About<'s>> = Vec::new();
    for signal in signals.iter().filter(|signal| belongs(signal)) {
        match groups.iter_mut().find(|(id, _)| *id == signal.subject_id) {
            Some((_, found)) => found.push(signal),
            None => groups.push((&signal.subject_id, vec![signal])),
        }
    }
    groups
}

/// Joins lines up to a length, and says how many were left out.
fn limit_lines(items: &[String], separator: &str, limit: usize) -> Option<String> {
    let mut joined = String::new();
    for (index, item) in items.iter().enumerate() {
        let next = if joined.is_empty() {
            item.clone()
        } else {
            format!("{joined}{separator}{item}")
        };

        // There has to be room to say what was left out.
        let room = if index + 1 < items.len() { 20 } else { 0 };
        if length(&next) + room > limit {
            let left = items.len() - index;
            return Some(format!("{joined}{separator}…{left} more"));
        }

        joined = next;
    }

    (!joined.is_empty()).then_some(joined)
}

/// Quotes text in a code block that it can't end.
fn quote(text: &str) -> String {
    let mut safe = String::new();
    let short = length(text) > MAX_QUOTED;
    let short = short.then(|| format!("{}…", cut(text, MAX_QUOTED - 1)));
    let text = short.as_deref().unwrap_or(text);
    let mut characters = text.chars().peekable();
    while let Some(character) = characters.next() {
        safe.push(character);
        if character == '`' && characters.peek().is_none_or(|next| *next == '`') {
            safe.push('\u{200b}');
        }
    }

    format!("```\n{safe}\n```")
}

fn describe_text(signals: &[&StoredSignal]) -> Option<String> {
    let withheld = |why: &str| {
        signals
            .iter()
            .any(|signal| signal.evidence["withheld"] == why)
    };
    if withheld("sexual_minors") {
        return Some("Text withheld: flagged as sexual content involving minors.".to_owned());
    }
    if withheld("unchecked") {
        return Some("Text withheld: it couldn't be screened.".to_owned());
    }

    let text = signals.iter().find_map(|signal| {
        let text = signal.content.as_ref()?["text"].as_str();
        text.filter(|text| !text.is_empty())
    });
    let is_removed = || {
        signals
            .iter()
            .any(|signal| signal.content_removed_at.is_some())
    };

    match text {
        Some(text) => Some(quote(text)),
        None => is_removed().then(|| "Text no longer kept.".to_owned()),
    }
}

/// Links to a file behind a spoiler, whatever its address holds.
fn link_file(index: usize, url: &str) -> String {
    let mut safe = String::new();
    for character in url.chars() {
        if matches!(character, '(' | ')' | '|') || is_whitespace(character) {
            safe.push_str(&format!("%{:02x}", u32::from(character)));
        } else {
            safe.push(character);
        }
    }

    format!("||[File {}]({safe})||", index + 1)
}

fn describe_content(
    guild_id: GuildId,
    messages: &[About<'_>],
    profiles: &[About<'_>],
    limit: usize,
) -> Option<String> {
    if messages.is_empty() && profiles.is_empty() {
        return None;
    }

    let mut lines = Vec::new();
    for (id, signals) in profiles.iter().take(MAX_MESSAGES) {
        let text = describe_text(signals).unwrap_or_else(|| "No text to show.".to_owned());
        lines.push(format!("Profile of <@{id}>\n{text}"));
    }

    for (id, signals) in messages.iter().take(MAX_MESSAGES) {
        let channel_id = signals[0].channel_id.as_deref().unwrap_or_default();
        let url = format!("https://discord.com/channels/{guild_id}/{channel_id}/{id}");
        let link = format!("[Jump to message]({url}) in <#{channel_id}>");
        lines.push(match describe_text(signals) {
            Some(text) => format!("{link}\n{text}"),
            None => link,
        });
    }

    let more = |count: usize, what: &str| {
        let more = count.saturating_sub(MAX_MESSAGES);
        (more > 0).then(|| format!("{more} more {what}"))
    };
    let unshown = [
        more(messages.len(), "flagged messages"),
        more(profiles.len(), "profile changes"),
    ];
    let unshown: Vec<_> = unshown.into_iter().flatten().collect();
    let more = if unshown.is_empty() {
        String::new()
    } else {
        format!("\n…and {}.", unshown.join(" and "))
    };
    let shown = limit_lines(&lines, "\n", limit.saturating_sub(length(&more)));

    Some(shown.unwrap_or_default() + &more)
}

fn describe_deletion(actor_id: Option<&str>, data: &Value) -> Option<String> {
    let count = deleted_ids(data).len();
    let messages = match count {
        0 => return None,
        1 => "1 message".to_owned(),
        count => format!("{count} messages"),
    };
    if data["action"] != DELETED_OUTSIDE {
        let place = if data["through"] == "dashboard" {
            "the dashboard"
        } else {
            "the alert"
        };
        let actor = actor_id.unwrap_or("null");
        return Some(format!("<@{actor}> deleted {messages} from {place}"));
    }

    let source = data["source"].as_str();
    let mut sources = MessageDeletionSource::ALL.iter();
    let source = sources.find(|known| Some(known.name()) == source);
    let deleter = data["deleted_by"].as_str().map(str::to_owned);
    let deleter = describe_deleter(source.copied(), &deleter);

    Some(format!("{messages} deleted by {deleter}"))
}

fn describe_target(case: &Case) -> String {
    let id = &case.subject_id;
    match (&case.member_id, case.subject_type) {
        (Some(id), _) => format!("<@{id}> (`{id}`)"),
        (None, DetectionSubjectType::Channel) => format!("<#{id}> (`{id}`)"),
        (None, DetectionSubjectType::Server) => "This server".to_owned(),
        _ => format!("`{id}`"),
    }
}

impl App {
    fn describe_signals(&self, settings: &GuildSettings, signals: &[StoredSignal]) -> Vec<String> {
        let mut kinds: Vec<(&str, f64, usize, bool)> = Vec::new();
        for signal in signals {
            match kinds.iter_mut().find(|(kind, ..)| *kind == signal.kind) {
                Some((_, confidence, count, is_fallback)) => {
                    *confidence = confidence.max(signal.confidence);
                    *count += 1;
                    *is_fallback &= signal.fallback;
                }
                None => kinds.push((&signal.kind, signal.confidence, 1, signal.fallback)),
            }
        }

        let describe = |(kind, confidence, count, is_fallback): &(&str, f64, usize, bool)| {
            // JavaScript rounds halves up.
            let percent = (confidence * 100.0 + 0.5).floor();
            let mut details = format!("{percent}% confident");
            if *count > 1 {
                details.push_str(&format!(", {count} times"));
            }

            if *is_fallback {
                details.push_str(", fallback result");
            }

            format!("{} ({details})", self.kind_label(settings, kind))
        };

        kinds.iter().map(describe).collect()
    }

    async fn describe_gaps(
        &self,
        guild_id: GuildId,
        signals: &[StoredSignal],
        messages: &[About<'_>],
    ) -> Result<Vec<String>, Failure> {
        use detection_gap as gap;

        if signals.is_empty() {
            return Ok(Vec::new());
        }

        let signal_ids = signals.iter().map(|signal| signal.id);
        let message_ids = messages.iter().map(|(id, _)| *id);
        let is_message = gap::subject_type
            .eq(DetectionSubjectType::Message)
            .and(gap::subject_id.eq_any(message_ids));

        let mut connection = self.database.get().await?;
        let gaps: Vec<(String, DetectionGapReason)> = gap::table
            .filter(gap::guild_id.eq(guild_id.to_string()))
            .filter(gap::signal_id.eq_any(signal_ids).or(is_message.nullable()))
            .order(gap::input)
            .select((gap::input, gap::reason))
            .load(&mut connection)
            .await?;

        // Messages that weren't scanned are listed apart from other gaps.
        let listed: Vec<(MessageId, Option<UserId>)> = messages
            .iter()
            .filter_map(|(id, signals)| {
                let author = signals[0].member_id.as_ref().and_then(|id| id.parse().ok());
                Some((id.parse().ok()?, author))
            })
            .collect();

        let skipped = skips::reasons(&mut connection, guild_id, &listed).await?;
        let skipped = skipped.iter().map(|why| describe_gap(MESSAGE_TEXT, *why));
        let gaps = gaps.iter().map(|(input, why)| describe_gap(input, *why));
        let mut all = Vec::new();
        for gap in gaps.chain(skipped) {
            if !all.contains(&gap) {
                all.push(gap);
            }
        }

        Ok(all)
    }

    /// Describes a case for an alert or a log.
    ///
    /// # Arguments
    ///
    /// * `without_content` - What to say where flagged content would be, when that can't be shown.
    pub async fn build_alert(
        &self,
        settings: &GuildSettings,
        case: &Case,
        mentions: Option<String>,
        without_content: Option<&str>,
    ) -> Result<BuiltAlert, Failure> {
        use repaint_database::tables::detection_action as action;
        use {
            detection_case_event as event, detection_case_signal as link,
            detection_signal as signal,
        };

        let guild_id = settings.id.to_string();

        let mut connection = self.database.get().await?;
        let on_link = link::guild_id
            .eq(signal::guild_id)
            .and(link::signal_id.eq(signal::id));
        let signals: Vec<StoredSignal> = signal::table
            .inner_join(link::table.on(on_link))
            .filter(link::guild_id.eq(&guild_id))
            .filter(link::case_id.eq(case.id))
            .order((signal::observed_at.desc(), signal::id.desc()))
            .limit(MAX_SIGNALS)
            .select(StoredSignal::as_select())
            .load(&mut connection)
            .await?;

        let actions: Vec<Action> = action::table
            .filter(action::guild_id.eq(&guild_id))
            .filter(action::case_id.eq(case.id))
            .order((action::created_at, action::position))
            .select(Action::as_select())
            .load(&mut connection)
            .await?;

        let deletions: Vec<(Option<String>, Value)> = event::table
            .filter(event::guild_id.eq(&guild_id))
            .filter(event::case_id.eq(case.id))
            .filter(event::type_.eq(DetectionCaseEventType::ModeratorAction))
            .order(event::id)
            .select((event::actor_id, event::data))
            .load(&mut connection)
            .await?;
        drop(connection);

        let messages = grouped(&signals, |signal| {
            signal.subject_type == DetectionSubjectType::Message
                && signal.channel_id.as_ref().is_some_and(|id| !id.is_empty())
        });
        let profiles = grouped(&signals, |signal| {
            signal.subject_type == DetectionSubjectType::Member
                && signal.evidence["account_surfaces"].is_array()
        });
        let mut shown: Vec<&str> = Vec::new();
        if without_content.is_none() {
            for (_, signals) in messages.iter().take(MAX_MESSAGES) {
                // One withheld part keeps all of a message's files out.
                let is_hidden = signals.iter().any(|signal| {
                    let withheld = signal.evidence["withheld"].as_str();
                    withheld.is_some_and(|why| !why.is_empty())
                        || signal.evidence["images"] == "sexual_minors"
                });
                let files = signals.iter().flat_map(|signal| files(signal));
                for file in files.filter(|file| !is_hidden && is_discord_media(file)) {
                    if !shown.contains(&file) {
                        shown.push(file);
                    }
                }
            }
        }

        let links: Vec<_> = shown
            .iter()
            .enumerate()
            .map(|(index, url)| link_file(index, url))
            .collect();
        let media = limit_lines(&links, " ", MEDIA_LENGTH);
        let content = match without_content {
            Some(instead) => Some(instead.to_owned()),
            None => {
                let taken = media.as_deref().map(length).unwrap_or_default();
                describe_content(settings.id, &messages, &profiles, CONTENT_LENGTH - taken)
            }
        };

        let shows_content = without_content.is_none()
            && (media.is_some() || content.as_ref().is_some_and(|text| text.contains("```")));

        // This counts every signal, as confirming does, and not only what's shown.
        let is_withheld = signals.iter().any(|signal| is_withheld(&signal.evidence));

        // Nobody reviews a case from an alert that can't show its content.
        let can_review = without_content.is_none() && is_reviewable(case.status);
        let yes = |is_so: bool| is_so.then_some("yes");
        let is_moderator = case.closed_by_type == Some(DetectionActorType::Moderator);
        let actions = actions
            .iter()
            .filter(|action| is_shown(action))
            .map(|action| format!("{}: {}", action_name(action), action_state(action)))
            .collect::<Vec<_>>();
        let deletions = deletions
            .iter()
            .filter_map(|(actor, data)| describe_deletion(actor.as_deref(), data))
            .collect::<Vec<_>>();

        let gaps = self.describe_gaps(settings.id, &signals, &messages).await?;
        let files: Vec<_> = shown
            .iter()
            .take(MAX_FILES)
            .map(|url| json!({ "url": url }))
            .collect();
        let kinds = self.describe_signals(settings, &signals);
        let kinds = limit_lines(&kinds, ", ", SIGNALS_LENGTH);
        let variables = object!({
            "detection_case_id": case.id,
            "detection_flow_name": case.flow_name,
            "detection_target": describe_target(case),
            "detection_content": content,
            "detection_media": media,
            "detection_files": files,
            "detection_signals": kinds.as_deref().unwrap_or("None"),
            "detection_status": status_text(case.status),
            "detection_score": case.score,
            "detection_actions": limit_lines(&actions, "\n", ACTIONS_LENGTH),
            "detection_deletions": limit_lines(&deletions, "\n", DELETIONS_LENGTH),
            "detection_not_checked": limit_lines(&gaps, "\n", GAPS_LENGTH),
            "detection_mentions": mentions,
            "detection_member_id": case.member_id,
            "detection_is_reviewable": yes(can_review),
            "detection_can_confirm": yes(can_review && !is_withheld),
            "detection_can_confirm_deleting": yes(can_review && is_withheld),
            "detection_can_punish": yes(can_review && case.member_id.is_some()),
            "detection_reviewer_id": case.closed_by_id.as_ref().filter(|_| is_moderator),
            "detection_opened_timestamp": seconds(case.opened_at),
            "detection_updated_timestamp": seconds(case.updated_at),
        });

        Ok(BuiltAlert {
            variables,
            shows_content,
        })
    }

    /// Logs a case, without anything that was flagged.
    pub async fn log_case(
        &self,
        settings: &GuildSettings,
        case: &Case,
    ) -> Result<Outcome, Failure> {
        const KEY: &str = "logging.detection_case";
        const LOGGED: [&str; 7] = [
            "detection_case_id",
            "detection_flow_name",
            "detection_target",
            "detection_signals",
            "detection_status",
            "detection_score",
            "detection_actions",
        ];
        if settings.data.logging.detection.webhooks.is_empty() {
            return Ok(Outcome::Skipped("no_log_channel"));
        }

        let hidden = Some("Not shown in logs.");
        let built = self.build_alert(settings, case, None, hidden).await?;
        let mut variables = built.variables;
        variables.retain(|name, _| LOGGED.contains(&name.as_str()));
        if let Rendered::Skipped(_) = settings.render(KEY, variables.clone())? {
            return Ok(Outcome::Skipped("response_disabled"));
        }

        let sent = self.send_log(settings, Category::Detection, KEY, variables, &[]);

        Ok(if sent.await.is_empty() {
            Outcome::Failed("log_not_sent")
        } else {
            Outcome::Done(None)
        })
    }
}

/// Whether moderators can still give their verdict on a case.
pub fn is_reviewable(status: DetectionCaseStatus) -> bool {
    matches!(
        status,
        DetectionCaseStatus::Open | DetectionCaseStatus::AutoResolved
    )
}

// The channel alerts go to. Only an age-restricted one in a webhook of Repaint's own is used.

/// How long it's remembered where a webhook posts.
const WEBHOOK_REMEMBERED: Duration = Duration::from_secs(10 * 60);

/// The most webhooks that are remembered.
const MAX_WEBHOOKS: usize = 1_000;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ChannelProblem {
    WebhookMissing,
    WrongChannel,
    NotAgeRestricted,
    NotOwned,
    Unavailable,
}

impl ChannelProblem {
    pub fn key(self) -> &'static str {
        match self {
            Self::WebhookMissing => "webhook_missing",
            Self::WrongChannel => "wrong_channel",
            Self::NotAgeRestricted => "not_age_restricted",
            Self::NotOwned => "not_owned",
            Self::Unavailable => "unavailable",
        }
    }

    pub fn reason(self) -> &'static str {
        match self {
            Self::WebhookMissing => "The alert webhook no longer exists.",
            Self::WrongChannel => {
                "The alert webhook posts to a different channel than the settings say."
            }
            Self::NotAgeRestricted => "The alert channel isn't age-restricted.",
            Self::NotOwned => "Repaint didn't create the alert webhook.",
            Self::Unavailable => "Repaint couldn't check the alert channel.",
        }
    }
}

/// Where a webhook posts.
#[derive(Clone, Copy)]
pub struct Destination {
    guild_id: Option<GuildId>,
    channel_id: Option<ChannelId>,
    is_own: bool,
    forgotten_at: Instant,
}

/// Where alerts' webhooks post, by their server and address.
pub type Destinations = HashMap<(GuildId, String), Destination>;

impl App {
    /// Checks that alerts can go where the settings say.
    ///
    /// # Arguments
    ///
    /// * `is_fresh` - Whether to ask Discord, whatever is remembered.
    pub async fn check_alert_channel(
        &self,
        guild_id: GuildId,
        saved: &guild::Webhook,
        is_fresh: bool,
    ) -> Result<ChannelId, ChannelProblem> {
        let key = (guild_id, saved.url.clone());
        let known = lock(&self.detecting.destinations).get(&key).copied();
        let known = known.filter(|known| !is_fresh && known.forgotten_at > Instant::now());
        let found = match known {
            Some(known) => known,
            None => {
                let webhook = Webhook::parse(&saved.url).ok_or(ChannelProblem::WebhookMissing)?;
                let found = self
                    .discord
                    .webhook_place(&webhook)
                    .await
                    .map_err(|_| ChannelProblem::Unavailable)?
                    .ok_or(ChannelProblem::WebhookMissing)?;

                let own = self.cache.me().map(|me| me.application_id);
                let found = Destination {
                    guild_id: found.guild_id,
                    channel_id: found.channel_id,
                    is_own: own.is_some() && found.application_id == own,
                    forgotten_at: Instant::now() + WEBHOOK_REMEMBERED,
                };

                let mut destinations = lock(&self.detecting.destinations);
                if destinations.len() >= MAX_WEBHOOKS {
                    destinations.clear();
                }

                destinations.insert(key, found);

                found
            }
        };

        let channel_id = found
            .channel_id
            .filter(|id| found.guild_id == Some(guild_id) && id.to_string() == saved.channel_id)
            .ok_or(ChannelProblem::WrongChannel)?;
        if !found.is_own {
            return Err(ChannelProblem::NotOwned);
        }

        match self.cache.channel(guild_id, channel_id) {
            None => Err(ChannelProblem::Unavailable),
            Some(channel) if !channel.nsfw => Err(ChannelProblem::NotAgeRestricted),
            Some(_) => Ok(channel_id),
        }
    }

    /// Forgets where webhooks in a channel post, since something about them changed.
    pub fn forget_alert_channel(&self, guild_id: GuildId, channel_id: ChannelId) {
        lock(&self.detecting.destinations)
            .retain(|(guild, _), known| *guild != guild_id || known.channel_id != Some(channel_id));
    }
}

// Posting alerts and keeping them up to date.

/// Discord's code for a webhook that's gone.
const UNKNOWN_WEBHOOK: u64 = 10_015;

/// Discord's code for a message that's gone.
const UNKNOWN_MESSAGE: u64 = 10_008;

/// What an alert shows instead once its channel isn't age-restricted any more.
const REDACTED: &str = "Removed while this channel isn't age-restricted.";

/// The most cases that are remembered while alerts are paused.
const MAX_MISSED: i32 = 1_000;

/// The most alerts that one sweep brings up to date.
const SWEEP_SIZE: i64 = 25;

/// How long a case's score can't mention anyone again.
const MENTION_PAUSE: Duration = Duration::from_secs(10 * 60);

/// What keeps an alert from being updated that trying again wouldn't help.
const SETTLED: [&str; 4] = [
    "response_disabled",
    "invalid_response",
    MISSING_PERMISSIONS,
    "no_alert",
];

#[derive(diesel::Queryable, Selectable)]
#[diesel(table_name = detection_alert)]
struct Alert {
    webhook_id: String,
    message_id: String,
    band: i32,
    is_escalated: bool,
    shows_content: bool,
}

#[derive(QueryableByName)]
struct DueAlert {
    #[diesel(sql_type = Integer)]
    case_id: i32,
    #[diesel(sql_type = Nullable<Integer>)]
    found: Option<i32>,
}

/// An alert that's about to be posted or edited.
struct Delivery<'d> {
    settings: &'d Arc<GuildSettings>,
    case: &'d Case,
    saved: &'d guild::Webhook,
    webhook: &'d Webhook,
    /// The alert this webhook already posted.
    own: Option<&'d Alert>,
    /// Whether this was asked for by a flow, and not only to show what changed.
    is_alert: bool,
    /// Whether it alerts again.
    is_fresh: bool,
    is_escalation: bool,
}

fn code(error: &DiscordError) -> u64 {
    match error {
        DiscordError::Refused { code, .. } => *code,
        _ => 0,
    }
}

fn alert_key(status: DetectionCaseStatus) -> &'static str {
    match status {
        DetectionCaseStatus::Open => "detection.alert_open",
        DetectionCaseStatus::AutoResolved => "detection.alert_auto_resolved",
        DetectionCaseStatus::Confirmed => "detection.alert_confirmed",
        DetectionCaseStatus::Dismissed => "detection.alert_dismissed",
        DetectionCaseStatus::Expired => "detection.alert_expired",
    }
}

pub fn mentions(roles: &[String]) -> Option<String> {
    let mentions: Vec<_> = roles.iter().map(|id| format!("<@&{id}>")).collect();
    (!mentions.is_empty()).then(|| mentions.join(" "))
}

/// Lets a message mention some roles and nobody else, whatever its template says.
pub fn mentioning(mut body: Object, roles: &[String]) -> Object {
    let mut allowed = json!({ "parse": [] });
    if !roles.is_empty() {
        allowed["roles"] = json!(roles);
    }
    body.insert("allowed_mentions".to_owned(), allowed);
    body
}

impl App {
    /// Alerts moderators of a case, or again when it got worse.
    pub async fn publish_alert(
        self: &Arc<Self>,
        settings: &Arc<GuildSettings>,
        case_id: i32,
    ) -> Result<Outcome, Failure> {
        self.send_alert(settings, case_id, true).await
    }

    /// Brings a case's alert up to date.
    pub async fn update_alert(
        self: &Arc<Self>,
        settings: &Arc<GuildSettings>,
        case_id: i32,
    ) -> Result<Outcome, Failure> {
        self.send_alert(settings, case_id, false).await
    }

    async fn find_alert(&self, guild_id: GuildId, case_id: i32) -> Result<Option<Alert>, Failure> {
        let mut connection = self.database.get().await?;
        let found = detection_alert::table
            .find((guild_id.to_string(), case_id))
            .select(Alert::as_select())
            .first(&mut connection);
        Ok(found.await.optional()?)
    }

    async fn send_alert(
        self: &Arc<Self>,
        settings: &Arc<GuildSettings>,
        case_id: i32,
        is_alert: bool,
    ) -> Result<Outcome, Failure> {
        let mut turn = self.detecting.alerts.join((settings.id, case_id));
        turn.come().await;
        let existing = self.find_alert(settings.id, case_id).await?;
        if !is_alert && existing.is_none() {
            return Ok(Outcome::Skipped("no_alert"));
        }
        let Some(case) = self.find_case(settings.id, case_id).await? else {
            return Ok(Outcome::Skipped("no_case"));
        };
        let Some(saved) = &settings.data.detection.alerts.webhook else {
            return Ok(Outcome::Skipped("no_alert_channel"));
        };

        let missed = is_alert.then_some(case_id);
        let checked = self.check_alert_channel(settings.id, saved, false).await;
        let parsed = Webhook::parse(&saved.url).ok_or(ChannelProblem::WebhookMissing);
        let webhook = match checked.and(parsed) {
            Ok(webhook) => webhook,
            Err(problem) => {
                self.pause_alerts(settings, saved, problem, missed).await?;
                return Ok(Outcome::Failed("alerts_paused"));
            }
        };

        self.resume_alerts(settings, &webhook).await?;

        // A webhook can only edit its own messages.
        let own = existing.filter(|alert| alert.webhook_id == webhook.id.to_string());
        let own = own.as_ref();

        // Escalating alerts again once, whatever the band.
        let is_escalation =
            case.escalated_at.is_some() && !own.is_some_and(|alert| alert.is_escalated);
        let is_worse = own.is_none_or(|alert| case.band > alert.band);
        let is_fresh = is_alert && (is_worse || is_escalation);
        if !is_fresh && own.is_none() {
            return Ok(Outcome::Skipped("no_alert"));
        }

        let delivery = Delivery {
            settings,
            case: &case,
            saved,
            webhook: &webhook,
            own,
            is_alert,
            is_fresh,
            is_escalation,
        };

        self.deliver_alert(delivery).await
    }

    async fn deliver_alert(self: &Arc<Self>, delivery: Delivery<'_>) -> Result<Outcome, Failure> {
        let Delivery {
            settings,
            case,
            saved,
            own,
            is_fresh,
            ..
        } = delivery;

        let guild_id = settings.id;
        let roles = &settings.data.detection.alerts.mention_roles;

        // An edit can't mention anyone, so only a new alert names the roles.
        let roles = if is_fresh && own.is_none() {
            &roles[..]
        } else {
            &[]
        };
        let built = self
            .build_alert(settings, case, mentions(roles), None)
            .await?;
        let key = alert_key(case.status);
        let body = match settings.render(key, built.variables)? {
            Rendered::Ready { body, .. } => body,
            Rendered::Skipped(_) => return Ok(Outcome::Skipped("response_disabled")),
            Rendered::Invalid(_) => {
                let place = Place {
                    response_key: Some(key),
                    ..Place::server(guild_id)
                };
                let operation = "Render an AI Auto Moderation alert.";
                self.report_message(guild_id, place, operation);
                return Ok(Outcome::Failed("invalid_response"));
            }
        };

        let posted = self.post_alert(&delivery, body, roles, built.shows_content);
        let error = match posted.await {
            Err(Failure::Discord(error)) => error,
            result => return result,
        };
        if code(&error) == UNKNOWN_WEBHOOK {
            if let Ok(channel_id) = saved.channel_id.parse() {
                self.forget_alert_channel(guild_id, channel_id);
            }
            let missed = delivery.is_alert.then_some(case.id);
            let problem = ChannelProblem::WebhookMissing;
            self.pause_alerts(settings, saved, problem, missed).await?;
            return Ok(Outcome::Failed("alerts_paused"));
        }
        if !is_forbidden(&error) {
            return Err(error.into());
        }

        let operation = "Post an AI Auto Moderation alert.";
        let report = Report::new(guild_id, Problem::MissingPermissions, operation);
        self.errors.record(report);

        Ok(Outcome::Failed(MISSING_PERMISSIONS))
    }

    /// Edits a case's alert, or posts one when there is none.
    async fn post_alert(
        &self,
        delivery: &Delivery<'_>,
        body: Object,
        roles: &[String],
        shows_content: bool,
    ) -> Result<Outcome, Failure> {
        use detection_alert as alert;

        let Delivery { settings, case, .. } = delivery;
        let guild_id = settings.id;
        let id = (guild_id.to_string(), case.id);

        if let Some(own) = delivery.own {
            let message_id = own.message_id.parse().map_err(|_| unreadable_id())?;
            let edit = mentioning(body.clone(), &[]);
            let edited = self
                .discord
                .edit_webhook_message(delivery.webhook, message_id, &edit, &[])
                .await;

            match edited {
                Ok(_) => {
                    self.mark_shown(guild_id, case.id, shows_content, false)
                        .await?;

                    if delivery.is_fresh {
                        let mut connection = self.database.get().await?;
                        diesel::update(alert::table.find((&id.0, id.1)))
                            .set((
                                alert::band.eq(case.band),
                                alert::is_escalated.eq(case.escalated_at.is_some()),
                                alert::updated_at.eq(Timestamp::now()),
                            ))
                            .execute(&mut connection)
                            .await?;
                        drop(connection);

                        self.mention_again(delivery, message_id).await;
                    }

                    return Ok(Outcome::Done(None));
                }
                Err(error) if code(&error) == UNKNOWN_MESSAGE => {
                    self.forget_alert(guild_id, case.id).await?;
                }
                Err(error) => return Err(error.into()),
            }

            // Someone deleted the alert, and only a flow that alerts again brings it back.
            if !delivery.is_alert {
                return Ok(Outcome::Skipped("alert_deleted"));
            }
        }

        let body = mentioning(body, roles);
        let message = self.discord.post(delivery.webhook, &body, &[]).await?;
        let values = (
            alert::shows_content.eq(shows_content),
            alert::is_redacted.eq(false),
            alert::channel_id.eq(&delivery.saved.channel_id),
            alert::webhook_id.eq(delivery.webhook.id.to_string()),
            alert::message_id.eq(message.id.to_string()),
            alert::band.eq(case.band),
            alert::is_escalated.eq(case.escalated_at.is_some()),
            alert::updated_at.eq(Timestamp::now()),
        );

        let mut connection = self.database.get().await?;
        diesel::insert_into(alert::table)
            .values((
                alert::guild_id.eq(&id.0),
                alert::case_id.eq(id.1),
                values.clone(),
            ))
            .on_conflict((alert::guild_id, alert::case_id))
            .do_update()
            .set(values)
            .execute(&mut connection)
            .await?;

        Ok(Outcome::Done(None))
    }

    /// Mentions the alert roles below an alert that got worse, as far as the settings want that.
    async fn mention_again(&self, delivery: &Delivery<'_>, message_id: MessageId) {
        let settings = delivery.settings;
        let case = delivery.case;
        let alerts = &settings.data.detection.alerts;
        let Some(mentions) = mentions(&alerts.mention_roles) else {
            return;
        };

        match alerts.mention_again {
            MentionAgain::Never => return,
            MentionAgain::Escalation if !delivery.is_escalation => return,
            MentionAgain::Band if !delivery.is_escalation => {
                let key = (settings.id, case.id);
                if !self.detecting.mentioned.claim(key, MENTION_PAUSE) {
                    return;
                }
            }
            _ => {}
        }

        let guild_id = settings.id;
        let url = delivery
            .saved
            .channel_id
            .parse::<ChannelId>()
            .map(|channel_id| message_url(guild_id, channel_id, message_id));
        let variables = object!({
            "detection_case_id": case.id,
            "detection_mentions": mentions,
            "detection_alert_url": url.unwrap_or_default(),
            "detection_is_escalated": delivery.is_escalation,
        });

        let key = "detection.alert_mention";
        let roles = &alerts.mention_roles;
        self.post_alert_notice(settings, delivery.webhook, key, variables, roles)
            .await;
    }

    /// Posts something short in the alert channel. What goes wrong is only reported.
    async fn post_alert_notice(
        &self,
        settings: &GuildSettings,
        webhook: &Webhook,
        key: &str,
        variables: Object,
        roles: &[String],
    ) {
        let sent = async {
            if let Rendered::Ready { body, .. } = settings.render(key, variables)? {
                let body = mentioning(body, roles);
                self.discord.post(webhook, &body, &[]).await?;
            }
            Ok::<_, Failure>(())
        };

        if let Err(failure) = sent.await {
            self.report(&failure, CASE_WORK, Place::server(settings.id));
        }
    }

    async fn mark_shown(
        &self,
        guild_id: GuildId,
        case_id: i32,
        shows_content: bool,
        is_redacted: bool,
    ) -> Result<(), Failure> {
        use detection_alert as alert;

        let mut connection = self.database.get().await?;
        diesel::update(alert::table.find((guild_id.to_string(), case_id)))
            .set((
                alert::shows_content.eq(shows_content),
                alert::is_redacted.eq(is_redacted),
                alert::updated_at.eq(Timestamp::now()),
            ))
            .execute(&mut connection)
            .await?;

        Ok(())
    }

    async fn forget_alert(&self, guild_id: GuildId, case_id: i32) -> Result<(), Failure> {
        let mut connection = self.database.get().await?;
        diesel::delete(detection_alert::table.find((guild_id.to_string(), case_id)))
            .execute(&mut connection)
            .await?;
        Ok(())
    }

    /// Notes that alerts can't be posted, and takes flagged content out of a channel that isn't
    /// age-restricted any more.
    ///
    /// # Arguments
    ///
    /// * `missed` - The case whose alert couldn't be posted because of it.
    async fn pause_alerts(
        self: &Arc<Self>,
        settings: &Arc<GuildSettings>,
        saved: &guild::Webhook,
        problem: ChannelProblem,
        missed: Option<i32>,
    ) -> Result<(), Failure> {
        use detection_alert_pause as pause;

        let guild_id = settings.id.to_string();

        let mut connection = self.database.get().await?;
        diesel::insert_into(pause::table)
            .values((
                pause::guild_id.eq(&guild_id),
                pause::problem.eq(problem.key()),
                pause::paused_at.eq(Timestamp::now()),
            ))
            .on_conflict(pause::guild_id)
            .do_update()
            .set(pause::problem.eq(problem.key()))
            .execute(&mut connection)
            .await?;

        if let Some(case_id) = missed {
            sql_query(
                r#"UPDATE "DetectionAlertPause"
                    SET missed_case_ids = array_append(missed_case_ids, $1)
                    WHERE guild_id = $2 AND NOT ($1 = ANY(missed_case_ids))
                        AND cardinality(missed_case_ids) < $3"#,
            )
            .bind::<Text, _>(case_id.to_string())
            .bind::<Text, _>(&guild_id)
            .bind::<Integer, _>(MAX_MISSED)
            .execute(&mut connection)
            .await?;
        }

        let operation = format!("Post AI Auto Moderation alerts. {}", problem.reason());
        let report = Report::new(settings.id, Problem::DetectionAlertChannel, &operation);
        self.errors.record(report);

        // Only a channel that's known to be the one in the settings is posted in. The notice has
        // nothing of what was flagged.
        let webhook = Webhook::parse(&saved.url);
        let Some(webhook) = webhook.filter(|_| problem == ChannelProblem::NotAgeRestricted) else {
            return Ok(());
        };

        let claimed = diesel::update(pause::table.find(&guild_id))
            .filter(pause::is_noticed.eq(false))
            .set(pause::is_noticed.eq(true))
            .execute(&mut connection)
            .await?;
        drop(connection);

        // What the channel already has comes out too. Waiting for every edit would hold this up.
        let app = Arc::clone(self);
        let own = Arc::clone(settings);
        let saved = saved.clone();
        self.tasks.spawn(async move {
            if let Err(failure) = app.redact_alerts(&own, &saved).await {
                app.report(&failure, CASE_WORK, Place::server(own.id));
            }
        });

        if claimed > 0 {
            let variables = object!({ "detection_pause_reason": problem.reason() });
            let key = "detection.alerts_paused";
            self.post_alert_notice(settings, &webhook, key, variables, &[])
                .await;
        }

        Ok(())
    }

    /// Ends a pause, and says how many alerts it kept from being posted.
    async fn resume_alerts(
        &self,
        settings: &GuildSettings,
        webhook: &Webhook,
    ) -> Result<(), Failure> {
        use detection_alert_pause as pause;

        let mut connection = self.database.get().await?;
        let ended: Option<(bool, Option<Vec<String>>)> =
            diesel::delete(pause::table.find(settings.id.to_string()))
                .returning((pause::is_noticed, pause::missed_case_ids))
                .get_result(&mut connection)
                .await
                .optional()?;
        drop(connection);

        let Some((is_noticed, missed)) = ended else {
            return Ok(());
        };

        let count = missed.unwrap_or_default().len();
        if is_noticed || count > 0 {
            let variables = object!({ "detection_missed_count": count });
            let key = "detection.alerts_resumed";
            self.post_alert_notice(settings, webhook, key, variables, &[])
                .await;
        }

        Ok(())
    }

    /// Takes flagged content out of every alert a webhook posted.
    async fn redact_alerts(
        &self,
        settings: &GuildSettings,
        saved: &guild::Webhook,
    ) -> Result<(), Failure> {
        use detection_alert as alert;

        let Some(webhook) = Webhook::parse(&saved.url) else {
            return Ok(());
        };

        let mut connection = self.database.get().await?;
        let cases: Vec<i32> = alert::table
            .filter(alert::guild_id.eq(settings.id.to_string()))
            .filter(alert::channel_id.eq(&saved.channel_id))
            .filter(alert::webhook_id.eq(webhook.id.to_string()))
            .filter(alert::shows_content.eq(true))
            .order(alert::updated_at.desc())
            .select(alert::case_id)
            .load(&mut connection)
            .await?;
        drop(connection);

        for case_id in cases {
            if let Err(failure) = self.redact_alert(settings, &webhook, case_id).await {
                self.report(&failure, CASE_WORK, Place::server(settings.id));
            }
        }

        Ok(())
    }

    async fn redact_alert(
        &self,
        settings: &GuildSettings,
        webhook: &Webhook,
        case_id: i32,
    ) -> Result<(), Failure> {
        let mut turn = self.detecting.alerts.join((settings.id, case_id));
        turn.come().await;
        let alert = self.find_alert(settings.id, case_id).await?;
        let case = self.find_case(settings.id, case_id).await?;
        let (Some(alert), Some(case)) = (alert.filter(|alert| alert.shows_content), case) else {
            return Ok(());
        };

        let built = self.build_alert(settings, &case, None, Some(REDACTED));
        let variables = built.await?.variables;
        let key = alert_key(case.status);
        self.empty_alert(settings, webhook, &alert, key, variables)
            .await?;

        self.mark_shown(settings.id, case_id, false, true).await
    }

    /// Replaces an alert with something that holds nothing flagged, whatever the server's own
    /// template does.
    async fn empty_alert(
        &self,
        settings: &GuildSettings,
        webhook: &Webhook,
        alert: &Alert,
        key: &str,
        variables: Object,
    ) -> Result<(), Failure> {
        let body = match settings.render(key, variables) {
            Ok(Rendered::Ready { body, .. }) => body,
            other => {
                if let Err(error) = other {
                    self.report(&error.into(), CASE_WORK, Place::server(settings.id));
                }
                object!({
                    "flags": 1 << 15,
                    "components": [{ "type": 10, "content": "Alert content removed." }],
                })
            }
        };

        let message_id = alert.message_id.parse().map_err(|_| unreadable_id())?;
        let body = mentioning(body, &[]);
        let edited = self
            .discord
            .edit_webhook_message(webhook, message_id, &body, &[]);

        match edited.await {
            Err(error) if ![UNKNOWN_MESSAGE, UNKNOWN_WEBHOOK].contains(&code(&error)) => {
                Err(error.into())
            }
            _ => Ok(()),
        }
    }

    /// Empties the alert of a case that doesn't exist any more.
    async fn remove_alert(&self, settings: &GuildSettings, case_id: i32) -> Result<(), Failure> {
        let mut turn = self.detecting.alerts.join((settings.id, case_id));
        turn.come().await;
        let Some(alert) = self.find_alert(settings.id, case_id).await? else {
            return Ok(());
        };

        let saved = settings.data.detection.alerts.webhook.as_ref();
        let webhook = saved.and_then(|saved| Webhook::parse(&saved.url));

        // Only the webhook that posted an alert can edit it. Without it, nothing more can be done.
        let webhook = webhook.filter(|webhook| webhook.id.to_string() == alert.webhook_id);
        if let Some(webhook) = webhook {
            let variables = object!({ "detection_case_id": case_id });
            let key = "detection.alert_removed";
            self.empty_alert(settings, &webhook, &alert, key, variables)
                .await?;
        }

        self.forget_alert(settings.id, case_id).await
    }

    /// Checks the alert channel after something about it changed.
    pub async fn alert_channel_changed(
        self: &Arc<Self>,
        guild_id: GuildId,
        channel_id: ChannelId,
    ) -> Result<(), Failure> {
        let settings = self.settings.guild(guild_id).await?;
        let saved = settings.data.detection.alerts.webhook.as_ref();
        let Some(saved) = saved.filter(|saved| saved.channel_id == channel_id.to_string()) else {
            return Ok(());
        };

        match self.check_alert_channel(guild_id, saved, false).await {
            Ok(_) => Ok(()),
            Err(problem) => self.pause_alerts(&settings, saved, problem, None).await,
        }
    }

    /// Brings alerts up to date that don't show what their case is now.
    pub async fn sweep_alerts(self: &Arc<Self>, guild_id: GuildId) -> Result<(), Failure> {
        let settings = self.settings.guild(guild_id).await?;

        // Without a channel that can be used, only alerts of cases that are gone are emptied, which
        // just takes content away.
        let mut is_usable = false;
        if let Some(saved) = &settings.data.detection.alerts.webhook {
            match self.check_alert_channel(guild_id, saved, false).await {
                Ok(_) => is_usable = true,
                Err(problem) => self.pause_alerts(&settings, saved, problem, None).await?,
            }
        }

        let mut connection = self.database.get().await?;
        let due: Vec<DueAlert> = sql_query(
            r#"SELECT alert.case_id, found.id AS found
                FROM "DetectionAlert" AS alert
                LEFT JOIN "DetectionCase" AS found
                    ON found.guild_id = alert.guild_id AND found.id = alert.case_id
                WHERE alert.guild_id = $1 AND ($2 OR found.id IS NULL)
                    AND (found.id IS NULL OR alert.is_redacted
                        OR found.updated_at > alert.updated_at
                        OR alert.shows_content AND EXISTS (
                            SELECT 1 FROM "DetectionCaseSignal" AS link
                            JOIN "DetectionSignal" AS signal
                                ON signal.guild_id = link.guild_id AND signal.id = link.signal_id
                            WHERE link.guild_id = alert.guild_id AND link.case_id = alert.case_id
                                AND signal.content_removed_at > alert.updated_at))
                ORDER BY alert.updated_at LIMIT $3"#,
        )
        .bind::<Text, _>(guild_id.to_string())
        .bind::<Bool, _>(is_usable)
        .bind::<diesel::sql_types::BigInt, _>(SWEEP_SIZE)
        .load(&mut connection)
        .await?;
        drop(connection);

        for DueAlert { case_id, found } in due {
            let swept = async {
                if found.is_none() {
                    return self.remove_alert(&settings, case_id).await;
                }

                let outcome = self.update_alert(&settings, case_id).await?;
                let (Outcome::Skipped(code) | Outcome::Failed(code)) = outcome else {
                    return Ok(());
                };

                // It isn't picked again until something changes.
                if SETTLED.contains(&code) {
                    use detection_alert as alert;

                    let mut connection = self.database.get().await?;
                    diesel::update(alert::table.find((guild_id.to_string(), case_id)))
                        .set((
                            alert::is_redacted.eq(false),
                            alert::updated_at.eq(Timestamp::now()),
                        ))
                        .execute(&mut connection)
                        .await?;
                }

                Ok(())
            };

            if let Err(failure) = swept.await {
                self.report(&failure, CASE_WORK, Place::server(guild_id));
            }
        }

        Ok(())
    }
}

fn unreadable_id() -> Failure {
    Failure::Other("an alert's message ID can't be read".to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_what_was_not_checked() {
        let name = |input| describe_gap(input, DetectionGapReason::Timeout);
        assert_eq!(name("message_text"), "The message: timed out");
        assert_eq!(name("custom_signal:spam"), "Custom signal spam: timed out");
        assert_eq!(
            name("plugin.own.scan.text"),
            "Plugin app own.scan text: timed out"
        );
        assert_eq!(name("plugin.scan"), "Plugin app scan: timed out");
        assert_eq!(name("other"), "other: timed out");
    }

    #[test]
    fn keeps_flagged_text_in_its_quote() {
        assert_eq!(quote("a``b`"), "```\na`\u{200b}`b`\u{200b}\n```");
        assert!(quote(&"x".repeat(400)).ends_with("x…\n```"));
        assert_eq!(
            link_file(0, "https://a/(b)|"),
            "||[File 1](https://a/%28b%29%7c)||"
        );
    }

    #[test]
    fn only_shows_files_that_discord_hosts() {
        assert!(is_discord_media(
            "https://cdn.discordapp.com/attachments/1/2/a.png"
        ));
        assert!(is_discord_media(
            "https://images-ext-1.discordapp.net/external/a"
        ));
        for url in [
            "http://cdn.discordapp.com/a",
            "https://cdn.discordapp.com:8443/a",
            "https://a@cdn.discordapp.com/a",
            "https://cdn.discordapp.com.example.com/a",
            "https://images-ext-.discordapp.net/a",
        ] {
            assert!(!is_discord_media(url), "{url}");
        }
    }

    #[test]
    fn says_how_many_lines_were_left_out() {
        let items = ["a".repeat(30), "b".repeat(30), "c".repeat(30)];
        assert_eq!(
            limit_lines(&items, "\n", 60),
            Some(format!("{}\n…2 more", items[0]))
        );
        assert_eq!(limit_lines(&items[..1], "\n", 30), Some(items[0].clone()));
        assert_eq!(limit_lines(&[], "\n", 30), None);
    }
}
