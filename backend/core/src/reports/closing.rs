//! What closes a report without a reviewer, and what changes one that's still open.

use std::{collections::HashMap, sync::Arc};

use futures_util::future::join_all;
use jiff::Timestamp;
use repaint_config::reports::DeletionOutcome;
use repaint_database::tables::{
    MessageDeletionSource, MessageReportAutoReason, MessageReportStatus,
};

use super::{MessageReport, Part, are_on, queries};
use crate::{
    app::App,
    audit_log::{Action, Actor, Event, Reference},
    cache::member::User,
    deletions::Deleted,
    discord::ReceivedMessage,
    handling::{Failure, Place},
    ids::{ChannelId, GuildId, MessageId, UserId},
    settings::GuildSettings,
    variables::{member_variables, user_variables},
};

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
    pub(super) fn record_report_closing(
        &self,
        report: &MessageReport,
        actor: Actor,
        note: Option<&str>,
    ) {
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
    pub(super) async fn close_after_deletion(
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
    pub(super) async fn show_deletion(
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
        let (own_id, author_id): (UserId, _) = (me.user.id, author.id);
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
