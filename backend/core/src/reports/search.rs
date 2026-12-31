//! Finding open reports, leaderboards, and who can't report.

use jiff::Timestamp;
use repaint_config::reports::{MAX_BLOCK, MIN_BLOCK, ReportBlock};
use repaint_responses::truncate;
use repaint_text::parse_duration;

use super::{MessageReport, queries, review::can_review};
use crate::{
    app::App,
    cache::member::{Member, User},
    handling::{Failure, Reply},
    ids::UserId,
    settings::GuildSettings,
    variables::{member_variables, object, seconds, user_variables},
};

/// How the IDs of the buttons that turn a search's pages start. The direction, the viewer, whose
/// messages are shown and the page follow.
pub const SEARCH_BUTTONS: &str = "message-report-search:";

const PAGE_SIZE: i64 = 5;

/// The most characters of a report's reason that a search shows.
const SHOWN_REASON: usize = 180;

/// What a leaderboard counts.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Leaderboard {
    Accuracy,
    Activity,
    Reported,
}

impl Leaderboard {
    pub const ALL: [Self; 3] = [Self::Accuracy, Self::Activity, Self::Reported];

    pub fn name(self) -> &'static str {
        match self {
            Self::Accuracy => "accuracy",
            Self::Activity => "activity",
            Self::Reported => "reported",
        }
    }

    pub fn title(self) -> &'static str {
        match self {
            Self::Accuracy => "Most Accurate Reporters",
            Self::Activity => "Most Active Reporters",
            Self::Reported => "Most Reported Users",
        }
    }
}

/// Writes a report as one of a search's results.
fn result(report: &MessageReport) -> String {
    let reason = report.report_reason.as_deref().unwrap_or_default();
    // Each run of whitespace becomes a space, also where it starts or ends.
    let mut written = String::with_capacity(reason.len());
    for letter in reason.chars() {
        if !repaint_text::is_whitespace(letter) {
            written.push(letter);
        } else if !written.ends_with(' ') {
            written.push(' ');
        }
    }
    let reason = match truncate(&written, SHOWN_REASON) {
        reason if reason.is_empty() => "No reason provided.".into(),
        reason => reason,
    };
    let link = match (report.review_channel_id, report.review_message_id) {
        (Some(channel_id), Some(id)) => format!(
            " - [Open report](https://discord.com/channels/{}/{}/{})",
            report.guild_id, channel_id.0, id.0
        ),
        _ => String::new(),
    };
    format!(
        "**#{}** against <@{}>{link}\n<t:{}:f> - {reason}",
        report.id,
        report.author_id,
        seconds(report.reported_at)
    )
}

impl App {
    /// Says that someone doesn't manage the server's reports, or gets none when they do.
    pub fn refuse_report_manager(
        &self,
        settings: &GuildSettings,
        member: &Member,
    ) -> Result<Option<Reply>, Failure> {
        if can_review(member, settings) {
            return Ok(None);
        }
        let variables = member_variables("reviewer", &self.cache, settings.id, member);
        settings
            .reply("message_report.management_permission_denied", variables)
            .map(Some)
    }

    /// Shows a page of a server's open reports, or only of those about one member.
    pub async fn search_reports(
        &self,
        settings: &GuildSettings,
        reviewer: &Member,
        author_id: Option<UserId>,
        page: i64,
    ) -> Result<Reply, Failure> {
        let mut connection = self.database.get().await?;
        let total = queries::count_open(&mut connection, settings.id, author_id).await?;
        let mut variables = member_variables("reviewer", &self.cache, settings.id, reviewer);
        variables.extend(object!({ "message_report_search_target_id": author_id }));
        if total == 0 {
            return settings.reply("message_report.search_empty", variables);
        }
        let pages = (total + PAGE_SIZE - 1).div_euclid(PAGE_SIZE);
        let page = page.clamp(1, pages);
        let first = (page - 1) * PAGE_SIZE;
        let reports = queries::list_open(&mut connection, settings.id, author_id, first, PAGE_SIZE);
        let results: Vec<_> = reports.await?.iter().map(result).collect();
        variables.extend(object!({
            "message_report_search_results": results.join("\n\n"),
            "message_report_search_page": page,
            "message_report_search_total_pages": pages,
            "message_report_search_total_results": total,
            "message_report_search_controller_id": reviewer.id(),
            "message_report_search_has_pagination": pages > 1,
            "message_report_search_is_first_page": page == 1,
            "message_report_search_is_last_page": page == pages,
        }));
        settings.reply("message_report.search_results", variables)
    }

    /// Shows who's on top of one of a server's leaderboards.
    pub async fn show_report_leaderboard(
        &self,
        settings: &GuildSettings,
        reviewer: &Member,
        leaderboard: Leaderboard,
    ) -> Result<Reply, Failure> {
        let mut connection = self.database.get().await?;
        let ranked = queries::leaderboard(&mut connection, settings.id, leaderboard).await?;
        drop(connection);
        let entries: Vec<_> = ranked
            .iter()
            .enumerate()
            .map(|(index, ranked)| {
                let (id, count) = (ranked.id.0, ranked.count);
                let ending = match leaderboard {
                    Leaderboard::Accuracy => {
                        format!("**{}%** accurate ({count} reports)", ranked.score)
                    }
                    _ if count == 1 => format!("**{count}** report"),
                    _ => format!("**{count}** reports"),
                };
                format!("{}. <@{id}> (`{id}`) - {ending}", index + 1)
            })
            .collect();
        let mut variables = member_variables("reviewer", &self.cache, settings.id, reviewer);
        variables.extend(object!({
            "message_report_leaderboard_title": leaderboard.title(),
            "message_report_leaderboard_entries": entries.join("\n"),
        }));
        let key = if entries.is_empty() {
            "message_report.leaderboard_empty"
        } else {
            "message_report.leaderboard"
        };
        settings.reply(key, variables)
    }

    /// Keeps someone from reporting messages.
    ///
    /// # Arguments
    ///
    /// * `duration` - How long, as it was typed. Without one it lasts until it's lifted.
    pub async fn block_reporter(
        &self,
        settings: &GuildSettings,
        reviewer: &Member,
        target: &User,
        duration: Option<&str>,
    ) -> Result<Reply, Failure> {
        let mut variables = member_variables("reviewer", &self.cache, settings.id, reviewer);
        variables.extend(user_variables("target", target));
        if target.id == reviewer.id() {
            return settings.reply("message_report.blacklist_self", variables);
        }
        let now = Timestamp::now().as_millisecond();
        let until = match duration {
            None => None,
            Some(duration) => {
                let allowed = MIN_BLOCK as f64..=MAX_BLOCK as f64;
                let duration = parse_duration(duration).filter(|length| allowed.contains(length));
                let Some(duration) = duration else {
                    let key = "message_report.invalid_blacklist_duration";
                    return settings.reply(key, variables);
                };
                Some((now + duration as i64).div_euclid(1_000))
            }
        };
        let user_id = target.id.to_string();
        let current = settings.data.message_reports.block_of(&user_id, now);
        // One with an end can be replaced, but this one is there already.
        if until.is_none() && current.is_some_and(|block| block.until.is_none()) {
            return settings.reply("message_report.already_blacklisted", variables);
        }
        self.set_report_block(settings, &user_id, Some(until), now)
            .await?;
        variables.extend(object!({ "message_report_block_until": until }));
        settings.reply("message_report.blacklisted", variables)
    }

    /// Lets someone report messages again.
    pub async fn unblock_reporter(
        &self,
        settings: &GuildSettings,
        reviewer: &Member,
        target: &User,
    ) -> Result<Reply, Failure> {
        let mut variables = member_variables("reviewer", &self.cache, settings.id, reviewer);
        variables.extend(user_variables("target", target));
        let now = Timestamp::now().as_millisecond();
        let user_id = target.id.to_string();
        let reports = &settings.data.message_reports;
        if reports.block_of(&user_id, now).is_none() {
            return settings.reply("message_report.not_blacklisted", variables);
        }
        self.set_report_block(settings, &user_id, None, now).await?;
        settings.reply("message_report.unblacklisted", variables)
    }

    /// Saves whether someone can report.
    ///
    /// # Arguments
    ///
    /// * `block` - When the block ends, if it does, or none for no block.
    async fn set_report_block(
        &self,
        settings: &GuildSettings,
        user_id: &str,
        block: Option<Option<i64>>,
        now: i64,
    ) -> Result<(), Failure> {
        let block = block.map(|until| ReportBlock {
            user_id: user_id.to_owned(),
            until,
        });
        let change = |data: &mut repaint_config::Guild| {
            data.message_reports.set_block(user_id, block, now);
        };
        self.settings.change_guild(settings.id, change).await
    }
}
