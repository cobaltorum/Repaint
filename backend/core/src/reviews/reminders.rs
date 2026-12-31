//! Reminders that something has waited too long for a review.

use std::sync::Arc;

use jiff::{SignedDuration, Timestamp};
use repaint_responses::Rendered;

use super::{Reviewed, notify_mentions, queries, with_mentions};
use crate::{
    app::App,
    discord::Webhook,
    error_log::{Problem, Report},
    handling::{Failure, Place},
    variables::{object, seconds},
};

/// Reminds every server whose oldest report or ban request has waited too long.
pub async fn remind_all(app: &Arc<App>) -> Result<(), Failure> {
    for (what, operation) in [
        (Reviewed::Reports, "Send a message report reminder."),
        (Reviewed::BanRequests, "Send a ban request reminder."),
    ] {
        let mut connection = app.database.get().await?;
        let waiting = queries::waiting(&mut connection, what).await?;
        drop(connection);
        for waiting in waiting {
            if let Err(failure) = remind(app, what, waiting).await {
                app.report(&failure, operation, Place::server(waiting.guild_id));
            }
        }
    }
    Ok(())
}

async fn remind(app: &App, what: Reviewed, waiting: queries::Waiting) -> Result<(), Failure> {
    let guild_id = waiting.guild_id;
    let settings = app.settings.guild(guild_id).await?;
    let (is_on, reminder, webhook, prefix) = match what {
        Reviewed::Reports => {
            let own = &settings.data.message_reports;
            (own.enabled, &own.reminder, &own.webhook, "message_report")
        }
        Reviewed::BanRequests => {
            let own = &settings.data.ban_requests;
            (own.enabled, &own.reminder, &own.webhook, "ban_request")
        }
    };
    let (Some(saved), Some(oldest_at)) = (webhook, waiting.oldest_at) else {
        return Ok(());
    };
    let now = Timestamp::now();
    let ago = |milliseconds| now - SignedDuration::from_millis(milliseconds);
    if !is_on || !reminder.enabled || oldest_at > ago(reminder.after_ms) {
        return Ok(());
    }
    let Some(webhook) = Webhook::parse(&saved.url) else {
        let operation = "Post a review reminder.";
        let report = Report::new(guild_id, Problem::InvalidWebhook, operation);
        app.errors.record(report);
        return Ok(());
    };

    let mut connection = app.database.get().await?;
    let last = ago(reminder.repeat_ms);
    if !queries::claim_reminder(&mut connection, guild_id, what, now, last).await? {
        return Ok(());
    }
    let Some(oldest) = queries::oldest(&mut connection, guild_id, what).await? else {
        return Ok(());
    };
    drop(connection);

    let channel_id = oldest.review_channel_id.map(|id| id.0.to_string());
    let channel_id = channel_id.as_ref().unwrap_or(&saved.channel_id);
    let url = oldest.review_message_id.map(|id| {
        let id = id.0;
        format!("https://discord.com/channels/{guild_id}/{channel_id}/{id}")
    });
    let own = object!({
        "pending_count": waiting.count,
        "oldest_id": oldest.id,
        "oldest_timestamp": seconds(oldest_at),
        "oldest_url": url,
        "oldest_target_id": oldest.target_id,
        "reminder_role_mentions": notify_mentions(&reminder.mention_roles),
    });
    let own = own.into_iter();
    let variables = own.map(|(name, value)| (format!("{prefix}_{name}"), value));
    let key = format!("{prefix}.reminder");
    match settings.render(&key, variables.collect())? {
        Rendered::Ready { body, .. } => {
            let body = with_mentions(body, &reminder.mention_roles);
            app.discord.post(&webhook, &body, &[]).await?;
        }
        Rendered::Invalid(_) => {
            let place = Place {
                response_key: Some(&key),
                ..Place::server(guild_id)
            };
            app.report_message(guild_id, place, "Render a review reminder.");
        }
        Rendered::Skipped(_) => {}
    }
    Ok(())
}
