//! What reports and ban requests share: their messages in the review channel, the reminders about
//! them, and clearing all of them at once.

mod clear;
mod queries;
mod reminders;

use std::collections::BTreeSet;

use repaint_database::tables::ReviewReminderKind;
use repaint_responses::{Object, Rendered, uses_components_v2};
use serde_json::{Value, json};

use crate::{
    app::App,
    discord::{DiscordError, Webhook},
    error_log::{Problem, Report},
    handling::Failure,
    ids::MessageId,
    settings::GuildSettings,
};
pub use clear::{CLEAR_BUTTONS, PendingClear};
pub use reminders::remind_all;

/// The most roles Discord lets a message name as mentioned.
const MAX_MENTIONED_ROLES: usize = 100;

/// What moderators review.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Reviewed {
    Reports,
    BanRequests,
}

impl Reviewed {
    /// What buttons and messages call it.
    fn key(self) -> &'static str {
        match self {
            Self::Reports => "reports",
            Self::BanRequests => "ban_requests",
        }
    }

    fn reminder(self) -> ReviewReminderKind {
        match self {
            Self::Reports => ReviewReminderKind::MessageReports,
            Self::BanRequests => ReviewReminderKind::BanRequests,
        }
    }
}

fn is_mass_mention(role: &str) -> bool {
    matches!(role, "here" | "everyone")
}

/// Writes who a review pings, or none for nobody.
pub fn notify_mentions(roles: &[String]) -> Option<String> {
    let mentions: Vec<_> = roles
        .iter()
        .map(|role| {
            if is_mass_mention(role) {
                format!("@{role}")
            } else {
                format!("<@&{role}>")
            }
        })
        .collect();
    (!mentions.is_empty()).then(|| mentions.join(" "))
}

/// Lets a new review ping the roles it's for, and nobody else.
pub fn with_mentions(mut body: Object, roles: &[String]) -> Object {
    // This lets both through wherever they are, so what people wrote has them broken.
    let parsed: &[&str] = if roles.iter().any(|role| is_mass_mention(role)) {
        &["everyone"]
    } else {
        &[]
    };
    let named = roles.iter().filter(|role| !is_mass_mention(role));
    let named: BTreeSet<_> = named.take(MAX_MENTIONED_ROLES).collect();
    let allowed = json!({ "parse": parsed, "roles": named });
    body.insert("allowed_mentions".to_owned(), allowed);
    body
}

/// Prepares a message to take another's place.
fn as_edit(mut body: Object) -> Object {
    if uses_components_v2(&body) {
        body.insert("content".to_owned(), Value::Null);
        body.insert("embeds".to_owned(), json!([]));
    }
    body.insert("allowed_mentions".to_owned(), json!({ "parse": [] }));
    body
}

impl App {
    /// Changes a review's message.
    ///
    /// # Arguments
    ///
    /// * `operation` - What Repaint is doing, for the server's error log.
    ///
    /// # Returns
    ///
    /// Whether the server's version of the message could be used.
    pub async fn edit_review(
        &self,
        settings: &GuildSettings,
        webhook: &Webhook,
        id: MessageId,
        key: &str,
        variables: Object,
        operation: &str,
    ) -> Result<bool, Failure> {
        let body = match settings.render(key, variables.clone())? {
            Rendered::Ready { body, .. } => body,
            Rendered::Invalid(_) => return Ok(false),
            Rendered::Skipped(_) => return Ok(true),
        };
        let is_v2 = uses_components_v2(&body);
        let edit = async |body| {
            let body = as_edit(body);
            let edited = self.discord.edit_webhook_message(webhook, id, &body, &[]);
            edited.await
        };
        let error = match edit(body).await {
            Ok(_) => return Ok(true),
            Err(error) => error,
        };

        // A message with Components V2 can't lose them, so the server's own version, which has
        // none, gives way to the default.
        let is_layout_refused = matches!(
            error,
            DiscordError::Refused {
                is_layout_refused: true,
                ..
            }
        );
        if is_v2 || !is_layout_refused {
            return Err(error.into());
        }
        match settings.render_default(key, variables)? {
            Rendered::Ready { body, .. } if uses_components_v2(&body) => edit(body).await?,
            _ => return Err(error.into()),
        };
        self.errors.record(Report {
            response_key: Some(key),
            ..Report::new(settings.id, Problem::ReviewResponseFormat, operation)
        });
        Ok(true)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pings_only_the_chosen_roles() {
        let roles = |roles: &[&str]| {
            roles
                .iter()
                .map(|role| (*role).to_owned())
                .collect::<Vec<_>>()
        };
        assert_eq!(notify_mentions(&[]), None);
        let both = roles(&["here", "1"]);
        assert_eq!(notify_mentions(&both).unwrap(), "@here <@&1>");

        let allowed =
            |list: &[String]| with_mentions(Object::new(), list)["allowed_mentions"].clone();
        assert_eq!(
            allowed(&both),
            json!({ "parse": ["everyone"], "roles": ["1"] })
        );
        let twice = roles(&["2", "2"]);
        assert_eq!(allowed(&twice), json!({ "parse": [], "roles": ["2"] }));
    }
}
