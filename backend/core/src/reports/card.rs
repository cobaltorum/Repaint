//! The message in the review channel that shows a report.

use repaint_responses::{Object, Rendered};
use repaint_text::length;

use super::{MessageReport, queries};
use crate::{
    app::App,
    cache::member::User,
    discord::Webhook,
    error_log::{Problem, Report},
    handling::{Failure, Place},
    logging::Category,
    reviews::{notify_mentions, with_mentions},
    settings::GuildSettings,
    variables::{object, user_variables},
};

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
    pub(super) async fn publish_report(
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
        let (channel_id, id) = (message.channel_id, message.id);
        let published = queries::set_review_message(&mut connection, &shown, channel_id, id);
        let published = published.await?;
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
    pub(super) async fn update_report_card(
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
    pub(super) async fn finish_report_card(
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
