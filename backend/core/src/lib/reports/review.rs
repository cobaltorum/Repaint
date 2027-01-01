//! What reviewers do with a report.

use std::sync::Arc;

use jiff::Timestamp;
use repaint_config::moderation::{MAX_BLOCK, MIN_BLOCK, ReportBlock};
use repaint_database::tables::{InfractionAction, MessageDeletionSource, MessageReportStatus};
use repaint_responses::{Kind, Object, Rendered};
use repaint_text::{parse_duration, trim};
use serde_json::{Value, json};
use twilight_model::guild::Permissions;

use super::{MessageReport, Part, queries, refuse_when_off};
use crate::{
    app::App,
    lib::{
        audit_log::{Action, Actor, Event, Reference},
        cache::{Member, User},
        deletions::Attribution,
        error_log::{Problem, Report},
        handling::{Failure, Interaction, Place, Reply, find_command},
        infractions::{MAX_REASON_LENGTH, Person, Punishment, dashboard_permission},
        logging::names,
        permissions::Delegated,
        settings::GuildSettings,
        utils::{ChannelId, UserId, cut},
        variables::{member_variables, object, seconds, user_variables},
    },
};

/// How the IDs of the menus on older cards start. The report follows.
pub const ACTIONS_MENU: &str = "message-report-actions:";

/// How the ID of the form that punishes starts. The punishment and the report follow.
pub const PUNISH_FORM: &str = "message-report-punish:";

/// How a reviewer closes a report.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Review {
    Resolve,
    Disregard,
}

impl Review {
    fn status(self) -> MessageReportStatus {
        match self {
            Self::Resolve => MessageReportStatus::Resolved,
            Self::Disregard => MessageReportStatus::Disregarded,
        }
    }

    /// The end of its messages' names.
    fn key(self) -> &'static str {
        match self {
            Self::Resolve => "resolved",
            Self::Disregard => "disregarded",
        }
    }
}

/// What a reviewer can do from a report's card.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ReviewerAction {
    Review(Review),
    Delete(Part),
    Punish(InfractionAction),
}

impl ReviewerAction {
    /// Reads what was picked in a menu, such as `review:resolve`.
    pub fn read(text: &str) -> Option<Self> {
        Some(match text {
            "review:resolve" => Self::Review(Review::Resolve),
            "review:disregard" => Self::Review(Review::Disregard),
            "delete:original" => Self::Delete(Part::Original),
            "delete:reference" => Self::Delete(Part::Reference),
            _ => Self::Punish(punishment(text.strip_prefix("punish:")?)?),
        })
    }
}

fn punishment(name: &str) -> Option<InfractionAction> {
    use InfractionAction::{Ban, Kick, Mute, Warn};
    let mut known = [Warn, Mute, Kick, Ban].into_iter();
    known.find(|action| action.name() == name)
}

fn delegated(action: InfractionAction) -> Delegated {
    match action {
        InfractionAction::Warn => Delegated::Warn,
        InfractionAction::Mute => Delegated::Mute,
        InfractionAction::Unmute => Delegated::Unmute,
        InfractionAction::Kick => Delegated::Kick,
        InfractionAction::Ban => Delegated::Ban,
        InfractionAction::Unban => Delegated::Unban,
    }
}

/// Whether someone reviews a server's reports.
pub fn can_review(member: &Member, settings: &GuildSettings) -> bool {
    let reviewers = &settings.data.message_reports.reviewer_roles;
    member.roles.iter().any(|id| names(reviewers, *id))
}

/// Makes the form that asks a reviewer how to punish someone.
pub fn punish_form(
    settings: &GuildSettings,
    custom_id: String,
    title: String,
    action: InfractionAction,
) -> Value {
    let mut fields = Vec::new();
    if action != InfractionAction::Kick {
        let default = settings.default_expiration(action);
        let is_mute = action == InfractionAction::Mute;
        let placeholder = match default {
            Some(default) => format!("Default: {default}"),
            None if is_mute => "For example: 30m".to_owned(),
            None => "Permanent, or for example: 7d".to_owned(),
        };
        fields.push(json!({
            "type": 18,
            "label": "Duration",
            "component": {
                "type": 4,
                "custom_id": "expiration",
                "style": 1,
                "required": is_mute && default.is_none(),
                "max_length": 32,
                "placeholder": cut(&placeholder, 100),
            },
        }));
    }

    fields.push(json!({
        "type": 18,
        "label": "Reason",
        "component": {
            "type": 4,
            "custom_id": "reason",
            "style": 2,
            "required": settings.requires_reason(action),
            "max_length": MAX_REASON_LENGTH,
            "placeholder": "Why is this action being taken?",
        },
    }));

    json!({
        "custom_id": custom_id,
        "title": title,
        "components": fields,
    })
}

impl App {
    /// Does what a reviewer chose on a report's card.
    pub async fn act_on_report(
        self: &Arc<Self>,
        interaction: &Interaction,
        settings: &Arc<GuildSettings>,
        id: i32,
        action: ReviewerAction,
    ) -> Result<Reply, Failure> {
        if let Some(refusal) = refuse_when_off(settings, interaction.user())? {
            return Ok(refusal);
        }

        let reviewer = &interaction.member;
        match action {
            ReviewerAction::Review(review) => {
                self.discord.defer_reply(interaction, true).await?;
                self.review_report(settings, id, review, reviewer).await
            }
            ReviewerAction::Delete(part) => {
                self.discord.defer_reply(interaction, true).await?;
                self.delete_reported(settings, id, part, reviewer).await
            }
            ReviewerAction::Punish(action) => {
                if let Err(refusal) = self.open_report(settings, id, reviewer).await? {
                    return Ok(refusal);
                }

                let refusal = self.refuse_delegated(settings, reviewer, delegated(action), None);
                if let Some(refusal) = refusal.await? {
                    return Ok(refusal);
                }

                let name = action.name();
                let title = format!("{name} Reported User");
                let id = format!("{PUNISH_FORM}{name}:{id}");
                let form = punish_form(settings, id, title, action);
                self.discord.show_modal(interaction, &form).await?;

                Ok(Reply::none())
            }
        }
    }

    /// Finds a report for a reviewer, and who wrote its message. When they may not review or it's
    /// closed, this is the answer that says so.
    async fn open_report(
        &self,
        settings: &GuildSettings,
        id: i32,
        reviewer: &Member,
    ) -> Result<Result<(MessageReport, Arc<User>), Reply>, Failure> {
        if !can_review(reviewer, settings) {
            let mut variables = member_variables("reviewer", &self.cache, settings.id, reviewer);
            variables.extend(object!({ "message_report_id": id }));
            let key = "message_report.review_permission_denied";
            return settings.reply(key, variables).map(Err);
        }
        self.pending_report(settings, id, reviewer).await
    }

    /// The same, without asking whether they're a reviewer.
    async fn pending_report(
        &self,
        settings: &GuildSettings,
        id: i32,
        reviewer: &Member,
    ) -> Result<Result<(MessageReport, Arc<User>), Reply>, Failure> {
        let mut variables = member_variables("reviewer", &self.cache, settings.id, reviewer);

        let mut connection = self.database.get().await?;
        let report = queries::find(&mut connection, settings.id, id).await?;
        drop(connection);

        let Some(report) = report else {
            variables.extend(object!({ "message_report_id": id }));
            return settings
                .reply("message_report.not_found", variables)
                .map(Err);
        };

        let author = self.known_user(report.author_id).await?;
        if report.status == MessageReportStatus::Pending {
            return Ok(Ok((report, author)));
        }

        self.already_resolved(settings, &report, &author, variables)
            .map(Err)
    }

    fn already_resolved(
        &self,
        settings: &GuildSettings,
        report: &MessageReport,
        author: &User,
        mut variables: Object,
    ) -> Result<Reply, Failure> {
        variables.extend(user_variables("target", author));
        variables.extend(report.variables(None, 0));
        settings.reply("message_report.already_resolved", variables)
    }

    /// Finds what keeps a reviewer from doing something themselves, where the server asks for
    /// that, and gets the answer that says so.
    async fn refuse_delegated(
        &self,
        settings: &GuildSettings,
        reviewer: &Member,
        action: Delegated,
        channel_id: Option<ChannelId>,
    ) -> Result<Option<Reply>, Failure> {
        if !settings.data.message_reports.require_discord_permissions {
            return Ok(None);
        }

        let missing = self.missing_permission(settings, reviewer, action, channel_id, true);
        let Some(reason) = missing.await? else {
            return Ok(None);
        };

        let mut variables = member_variables("reviewer", &self.cache, settings.id, reviewer);
        variables.extend(object!({ "permission_reason": reason }));

        settings
            .reply("message_report.missing_discord_permission", variables)
            .map(Some)
    }

    /// Closes a report for one of the server's reviewers.
    pub async fn review_report(
        self: &Arc<Self>,
        settings: &GuildSettings,
        id: i32,
        review: Review,
        reviewer: &Member,
    ) -> Result<Reply, Failure> {
        match self.open_report(settings, id, reviewer).await? {
            Ok((report, author)) => {
                self.close_found(settings, report, &author, review, reviewer)
                    .await
            }
            Err(refusal) => Ok(refusal),
        }
    }

    /// Closes a report, without asking whether they're a reviewer.
    pub async fn close_report(
        self: &Arc<Self>,
        settings: &GuildSettings,
        id: i32,
        review: Review,
        reviewer: &Member,
    ) -> Result<Reply, Failure> {
        match self.pending_report(settings, id, reviewer).await? {
            Ok((report, author)) => {
                self.close_found(settings, report, &author, review, reviewer)
                    .await
            }
            Err(refusal) => Ok(refusal),
        }
    }

    async fn close_found(
        &self,
        settings: &GuildSettings,
        report: MessageReport,
        author: &User,
        review: Review,
        reviewer: &Member,
    ) -> Result<Reply, Failure> {
        let mut variables = member_variables("reviewer", &self.cache, settings.id, reviewer);

        let mut connection = self.database.get().await?;
        let status = review.status();
        let closed = queries::close(&mut connection, &report, status, reviewer.id(), None).await?;
        let Some(mut closed) = closed else {
            let latest = queries::find(&mut connection, settings.id, report.id)
                .await?
                .unwrap_or(report);
            return self.already_resolved(settings, &latest, author, variables);
        };
        drop(connection);

        self.record_report_closing(&closed, Actor::moderator(reviewer.id()), None);

        if review == Review::Disregard
            && let Some(app) = self.own.upgrade()
        {
            let guild_id = settings.id;
            let report_id = closed.id;
            self.tasks.spawn(async move {
                if let Err(failure) = app.report_disregarded(guild_id, report_id).await {
                    let operation = "Could not withdraw a disregarded report's signal.";
                    app.report(&failure, operation, Place::server(guild_id));
                }
            });
        }

        if review == Review::Resolve {
            closed = self.delete_on_resolve(settings, closed, reviewer).await?;
        }

        let label = status.name();
        let key = review.key();
        variables.extend(user_variables("target", author));
        variables.extend(closed.variables(Some(label), 0));
        self.finish_report_card(settings, &closed, key, variables.clone())
            .await;

        settings.reply(&format!("message_report.{key}"), variables)
    }

    /// Deletes the message of a report that was just resolved, if the server wants that and the
    /// reviewer may. It stays otherwise.
    async fn delete_on_resolve(
        &self,
        settings: &GuildSettings,
        report: MessageReport,
        reviewer: &Member,
    ) -> Result<MessageReport, Failure> {
        let automation = &settings.data.message_reports.automation;
        if !automation.delete_message_on_resolve || report.message_deleted {
            return Ok(report);
        }

        let channel_id = report.channel_id;
        let refusal =
            self.refuse_delegated(settings, reviewer, Delegated::Delete, Some(channel_id));
        if refusal.await?.is_some() {
            return Ok(report);
        }

        let deleted = self.delete_for(Some(reviewer.id()), channel_id, report.message_id);
        if let Err(error) = deleted.await {
            let operation = "Delete the message of a resolved report.";

            // When it's gone already, its event says who deleted it.
            if error.status() == Some(403) {
                self.errors.record(Report {
                    channel_id: Some(channel_id),
                    target_id: Some(report.author_id.cast()),
                    ..Report::new(settings.id, Problem::MissingPermissions, operation)
                });
            } else if !error.is_not_found() {
                let place = Place {
                    channel_id: Some(channel_id),
                    ..Place::server(settings.id)
                };
                self.report(&error.into(), operation, place);
            }

            return Ok(report);
        }

        self.record_reported_deletion(&report, Part::Original, reviewer, true);
        let marked = self.mark_reviewer_deletion(&report, Part::Original, reviewer);

        Ok(marked.await?.unwrap_or(report))
    }

    /// Notes in the audit log that a reviewer had one of a report's messages deleted.
    fn record_reported_deletion(
        &self,
        report: &MessageReport,
        part: Part,
        reviewer: &Member,
        is_on_resolve: bool,
    ) {
        let (author_id, channel_id) = match part {
            Part::Original => (Some(report.author_id), Some(report.channel_id)),
            Part::Reference => (
                report.reference_author_id.map(|id| id.0),
                report.reference_channel_id.map(|id| id.0),
            ),
        };

        self.audit.record(Event {
            target_id: author_id,
            channel_id,
            reference: Some(Reference::Report(report.id)),
            count: Some(1),
            note: is_on_resolve.then(|| "On resolving the report".to_owned()),
            ..Event::new(
                report.guild_id,
                Action::MessageDeleted,
                Actor::moderator(reviewer.id()),
            )
        });
    }

    async fn mark_reviewer_deletion(
        &self,
        report: &MessageReport,
        part: Part,
        reviewer: &Member,
    ) -> Result<Option<MessageReport>, Failure> {
        let by = Attribution {
            source: MessageDeletionSource::Reviewer,
            actor_id: Some(reviewer.id()),
        };
        let mut connection = self.database.get().await?;
        Ok(queries::mark_deleted(&mut connection, report, part, by, false).await?)
    }

    /// Deletes one of a report's messages for a reviewer.
    pub async fn delete_reported(
        &self,
        settings: &GuildSettings,
        id: i32,
        part: Part,
        reviewer: &Member,
    ) -> Result<Reply, Failure> {
        let report = match self.open_report(settings, id, reviewer).await? {
            Ok((report, _)) => report,
            Err(refusal) => return Ok(refusal),
        };
        let (kind, channel_id, message_id, is_deleted) = match part {
            Part::Original => (
                "original",
                Some(report.channel_id),
                Some(report.message_id),
                report.message_deleted,
            ),
            Part::Reference => (
                "reference",
                report.reference_channel_id.map(|id| id.0),
                report.reference_id.map(|id| id.0),
                report.reference_deleted,
            ),
        };

        let mut variables = member_variables("reviewer", &self.cache, settings.id, reviewer);
        variables.extend(object!({
            "message_report_deleted_channel_id": channel_id.unwrap_or(report.channel_id),
            "message_report_deleted_message_id": message_id.unwrap_or(report.message_id),
            "message_report_deleted_message_kind": kind,
        }));
        let answer = |key: &str| settings.reply(&format!("message_report.{key}"), variables);
        let (Some(channel_id), Some(message_id)) = (channel_id, message_id) else {
            return answer("delete_failed");
        };

        // Whoever deleted it is known already, and stays.
        if is_deleted {
            return answer("already_deleted");
        }

        let channel = self
            .discord
            .channel(settings.id, channel_id)
            .await
            .unwrap_or_default();

        // Repaint can't delete where it can't see, whatever the channel's settings seem to say.
        let is_visible = channel.is_some_and(|channel| !channel.is_hidden());
        let myself = self.myself(settings.id).await?;
        let permissions = self
            .cache
            .channel_permissions(settings.id, channel_id, &myself);
        let can_delete = permissions.is_some_and(|own| own.contains(Permissions::MANAGE_MESSAGES));
        if !is_visible || !can_delete {
            return answer("bot_delete_permission_denied");
        }

        let refusal =
            self.refuse_delegated(settings, reviewer, Delegated::Delete, Some(channel_id));
        if let Some(refusal) = refusal.await? {
            return Ok(refusal);
        }

        let deleted = self.delete_for(Some(reviewer.id()), channel_id, message_id);
        match deleted.await {
            Ok(()) => {}
            // Its event says who deleted it.
            Err(error) if error.is_not_found() => return answer("already_deleted"),
            Err(_) => return answer("delete_failed"),
        }

        let marked = self.mark_reviewer_deletion(&report, part, reviewer).await?;
        let Some(marked) = marked else {
            return answer("already_deleted");
        };

        self.record_reported_deletion(&report, part, reviewer, false);

        if marked.status == MessageReportStatus::Pending {
            self.show_deletion(settings, &marked, part, MessageDeletionSource::Reviewer)
                .await?;
        }

        answer("deleted")
    }

    /// Punishes whoever wrote a reported message, the way the form says, and offers to close the
    /// report.
    pub async fn punish_from_report(
        self: &Arc<Self>,
        interaction: &Interaction,
        settings: &Arc<GuildSettings>,
    ) -> Result<Reply, Failure> {
        if let Some(refusal) = refuse_when_off(settings, interaction.user())? {
            return Ok(refusal);
        }

        self.discord.defer_reply(interaction, true).await?;
        let form = interaction.custom_id.strip_prefix(PUNISH_FORM);
        let form = form.and_then(|form| {
            let (action, id) = form.split_once(':')?;
            Some((punishment(action)?, id.parse::<i32>().ok()?))
        });
        let unreadable = || Failure::Other("the form can't be read".to_owned());
        let (action, id) = form.ok_or_else(unreadable)?;

        let field = |name| {
            let text = interaction.field(name).map(trim);
            text.filter(|text| !text.is_empty()).map(str::to_owned)
        };
        let reviewer = &interaction.member;
        let reason = field("reason");
        let expiration = field("expiration");
        let mut reply = self
            .punish_reported(settings, id, reviewer, (action, reason, expiration), false)
            .await?;

        // One that was refused or failed leaves nothing to close the report for.
        let is_ready = matches!(reply.message, Some(Rendered::Ready { .. }));
        if is_ready && reply.kind != Kind::Error {
            let offered = object!({ "message_report_id": id });
            let offer = settings.render("message_report.close_offer", offered)?;
            reply = reply.offering(offer);
        }

        Ok(reply)
    }

    /// Punishes whoever wrote a reported message for a reviewer, unless that's refused.
    ///
    /// # Arguments
    ///
    /// * `on_dashboard` - No command runs there, so the punishment's permission in Discord stands
    ///   in for being allowed to use its command.
    pub async fn punish_reported(
        self: &Arc<Self>,
        settings: &Arc<GuildSettings>,
        id: i32,
        reviewer: &Arc<Member>,
        (action, reason, expiration): (InfractionAction, Option<String>, Option<String>),
        on_dashboard: bool,
    ) -> Result<Reply, Failure> {
        let name = action.name().to_lowercase();
        let may_use = match find_command(&name) {
            _ if on_dashboard => {
                let own = self.cache.permissions(settings.id, reviewer);
                own.contains(dashboard_permission(action).0)
            }
            Some(command) => self.may_use(settings, reviewer, command).await?,
            None => false,
        };
        if !may_use {
            let mut variables = member_variables("executor", &self.cache, settings.id, reviewer);
            variables.extend(object!({ "command_name": name }));
            return settings.reply("command.permission_denied", variables);
        }

        let refusal = self.refuse_delegated(settings, reviewer, delegated(action), None);
        if let Some(refusal) = refusal.await? {
            return Ok(refusal);
        }

        let (report, author) = match self.open_report(settings, id, reviewer).await? {
            Ok(found) => found,
            Err(refusal) => return Ok(refusal),
        };

        // A ban works on someone who left. The other punishments need them in the server.
        let is_ban = action == InfractionAction::Ban;
        let member = self.discord.member(settings.id, author.id).await;
        let target = match member.unwrap_or_default() {
            Some(member) => Person::Member(member),
            None if is_ban => Person::User(Arc::clone(&author)),
            None => {
                let mut variables =
                    member_variables("reviewer", &self.cache, settings.id, reviewer);
                variables.extend(user_variables("target", &author));
                variables.extend(report.variables(None, 0));
                return settings.reply("message_report.action_target_unavailable", variables);
            }
        };

        if is_ban {
            self.reports.keep(settings.id, author.id, report.id);
        }

        let data = Punishment {
            reason,
            expiration: expiration.filter(|_| action != InfractionAction::Kick),
            ..Punishment::new(action, target, Arc::clone(reviewer))
        };
        let outcome = self.punish(settings, data).await;
        let is_punished = matches!(&outcome, Ok(outcome) if outcome.infraction.is_some());
        if is_ban && !is_punished {
            self.reports.take_kept(settings.id, author.id);
        }

        Ok(outcome?.reply)
    }
}

// Finding open reports, leaderboards, and who can't report.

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

    let reason = match cut(&written, SHOWN_REASON) {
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
                let id = ranked.id.0;
                let count = ranked.count;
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_what_was_picked() {
        let read = ReviewerAction::read;
        let resolve = ReviewerAction::Review(Review::Resolve);
        assert_eq!(read("review:resolve"), Some(resolve));
        let ban = ReviewerAction::Punish(InfractionAction::Ban);
        assert_eq!(read("punish:Ban"), Some(ban));
        assert_eq!(read("punish:Unban"), None);
        assert_eq!(read("info:1"), None);
    }
}
