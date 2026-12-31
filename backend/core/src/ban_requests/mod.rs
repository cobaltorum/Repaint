//! Moderators asking others to ban someone.

mod queries;
mod review;

use diesel::Queryable;
use jiff::Timestamp;
use repaint_config::tiers::Limit;
use repaint_database::{CountedTable, next_id, tables::BanRequestStatus};
use repaint_responses::{Object, Rendered, break_mass_mentions};
use repaint_text::{is_permanent, length, parse_duration, trim};
use serde_json::{Value, json};
use twilight_model::id::marker::{GuildMarker, MessageMarker, UserMarker};

use crate::{
    app::App,
    cache::member::{Member, User},
    discord::Webhook,
    handling::{Failure, Interaction, Place, Reply},
    ids::{GuildId, MessageId, UserId},
    infractions::{MAX_REASON_LENGTH, timeout_until, until},
    logging::names,
    reviews::{notify_mentions, with_mentions},
    settings::GuildSettings,
    sql::SavedId,
    text::form_title,
    variables::{iso, object, seconds, user_variables},
};
use queries::{NewRequest, Stored};
pub use review::{BUTTONS, DENY_FORM, Review};

/// How the ID of the form that asks for a ban starts. Who it's about follows.
pub const REQUEST_FORM: &str = "ban-request-submit:";

/// Someone asking for a ban.
#[derive(Clone, Debug, Queryable)]
pub struct BanRequest {
    pub id: i32,
    #[diesel(deserialize_as = SavedId<GuildMarker>)]
    pub guild_id: GuildId,
    #[diesel(deserialize_as = SavedId<UserMarker>)]
    pub target_id: UserId,
    #[diesel(deserialize_as = SavedId<UserMarker>)]
    pub requested_by: UserId,
    pub requested_at: Timestamp,
    /// When the ban ends, or none for a permanent one.
    pub expires_at: Option<Timestamp>,
    pub reason: Option<String>,
    pub status: BanRequestStatus,
    pub review_message_id: Option<SavedId<MessageMarker>>,
    pub review_reason: Option<String>,
    pub resolved_by: Option<String>,
    pub resolved_at: Option<Timestamp>,
    /// Whether Repaint timed the user out while this waits.
    pub target_timed_out: bool,
    /// The ban it led to.
    pub infraction_id: Option<i32>,
}

impl BanRequest {
    /// Describes it for messages.
    ///
    /// # Arguments
    ///
    /// * `review` - What was done about it.
    fn variables(&self, review: Option<&str>) -> Object {
        let safe = |text: &Option<String>| text.as_deref().map(break_mass_mentions);
        let ends = self.expires_at.map(seconds);
        object!({
            "ban_request_id": self.id,
            "ban_request_status": self.status.name(),
            "ban_request_is_accepted": self.status == BanRequestStatus::Accepted,
            "ban_request_is_denied": self.status == BanRequestStatus::Denied,
            "ban_request_is_disregarded": self.status == BanRequestStatus::Disregarded,
            "ban_request_reason": safe(&self.reason),
            "ban_request_requested_at": iso(self.requested_at),
            "ban_request_requested_timestamp": seconds(self.requested_at),
            "ban_request_expires_at": self.expires_at.map(iso),
            "ban_request_expires_timestamp": ends,
            "ban_request_expires_in": ends.map(|ends| format!("<t:{ends}:R>")),
            "ban_request_is_permanent": self.expires_at.is_none(),
            "ban_request_target_timed_out": self.target_timed_out,
            "ban_request_review_message_id": self.review_message_id.map(|id| id.0),
            "ban_request_review_action": review,
            "ban_request_review_reason": safe(&self.review_reason),
            "ban_request_resolved_at": self.resolved_at.map(iso),
            "ban_request_resolved_timestamp": self.resolved_at.map(seconds),
            "ban_request_infraction_id": self.infraction_id,
        })
    }
}

/// Whether a server takes ban requests and has a place to review them.
pub fn are_on(settings: &GuildSettings) -> bool {
    let own = &settings.data.ban_requests;
    own.enabled && own.webhook.is_some()
}

/// Says that a server doesn't take ban requests, or gets none when it does.
pub fn refuse_when_off(settings: &GuildSettings, user: &User) -> Result<Option<Reply>, Failure> {
    if are_on(settings) {
        return Ok(None);
    }
    let reply = settings.reply(
        "ban_request.not_configured",
        user_variables("requester", user),
    );
    reply.map(Some)
}

/// Gets where a server reviews its ban requests, or none when that isn't a webhook.
fn webhook(settings: &GuildSettings) -> Option<Webhook> {
    let webhook = settings.data.ban_requests.webhook.as_ref()?;
    Webhook::parse(&webhook.url)
}

/// Makes the form that asks for a ban.
fn request_form(settings: &GuildSettings, target: &User) -> Value {
    json!({
        "custom_id": format!("{REQUEST_FORM}{}", target.id),
        "title": form_title(&format!("Ban request: {}", target.username)),
        "components": [
            {
                "type": 18,
                "label": "Duration",
                "component": {
                    "type": 4,
                    "custom_id": "duration",
                    "style": 1,
                    "required": false,
                    "max_length": 32,
                    "placeholder": "Permanent, or for example: 7d",
                },
            },
            {
                "type": 18,
                "label": "Reason",
                "component": {
                    "type": 4,
                    "custom_id": "reason",
                    "style": 2,
                    "required": settings.data.ban_requests.enforce_submission_reason,
                    "max_length": MAX_REASON_LENGTH,
                },
            },
        ],
    })
}

impl App {
    /// Opens the form that asks for a ban.
    pub async fn open_ban_request_form(
        &self,
        interaction: &Interaction,
        settings: &GuildSettings,
        target: &User,
    ) -> Result<Reply, Failure> {
        let form = request_form(settings, target);
        self.discord.show_modal(interaction, &form).await?;
        Ok(Reply::none())
    }

    /// Asks a server's reviewers to ban someone.
    pub async fn request_ban(
        &self,
        settings: &GuildSettings,
        target: &User,
        requester: &Member,
        duration: Option<&str>,
        reason: Option<&str>,
    ) -> Result<Reply, Failure> {
        let own = &settings.data.ban_requests;
        let mut variables = user_variables("requester", &requester.user);
        variables.extend(user_variables("target", target));
        let refuse =
            |reason: &str, variables| settings.reply(&format!("ban_request.{reason}"), variables);
        if target.id == requester.id() {
            return refuse("self", variables);
        }
        if self.cache.me().is_some_and(|me| me.user.id == target.id) {
            return refuse("bot", variables);
        }
        if self.discord.ban(settings.id, target.id).await?.is_some() {
            return refuse("already_banned", variables);
        }
        let member = self.discord.member(settings.id, target.id).await?;
        if let Some(member) = &member {
            let mut roles = member.roles.iter();
            if roles.any(|id| names(&own.immune_roles, *id)) {
                return refuse("immune", variables);
            }
            if !self.cache.outranks(settings.id, requester, member) {
                return refuse("hierarchy", variables);
            }
        }
        let reason = reason.map(trim).filter(|reason| !reason.is_empty());
        if reason.is_some_and(|reason| length(reason) > MAX_REASON_LENGTH) {
            return refuse("reason_too_long", variables);
        }
        if own.enforce_submission_reason && reason.is_none() {
            return refuse("reason_required", variables);
        }
        let expires_at = match duration.filter(|text| !is_permanent(trim(text))) {
            None => None,
            Some(text) => {
                let duration = parse_duration(text).filter(|duration| *duration > 0.0);
                let Some(end) = duration.and_then(until) else {
                    return refuse("invalid_expiration", variables);
                };
                Some(end)
            }
        };

        // Counted before it's saved, so one that fails afterwards can still be named.
        let mut connection = self.database.get().await?;
        let guild_id = settings.id.to_string();
        let id = next_id(&mut connection, &guild_id, CountedTable::BanRequest).await?;
        drop(connection);
        let new = NewRequest {
            id,
            guild_id: settings.id,
            target_id: target.id,
            requested_by: requester.id(),
            expires_at,
            reason,
        };
        let limit = settings.limit(Limit::PendingBanRequests);
        let request = match queries::store(&self.database, new, limit).await? {
            Stored::New(request) => request,
            Stored::Existing(request) => {
                variables.extend(request.variables(None));
                return refuse("already_pending", variables);
            }
            Stored::Full => {
                variables.extend(object!({ "open_limit": limit }));
                return refuse("limit_reached", variables);
            }
        };
        let member = member.as_deref();
        let published = self.publish_ban_request(settings, request, target, member, requester);
        match published.await? {
            Some(request) => {
                variables.extend(request.variables(None));
                settings.reply("ban_request.submitted", variables)
            }
            None => {
                variables.extend(object!({ "ban_request_id": id }));
                refuse("failed", variables)
            }
        }
    }

    /// Posts a new request where it's reviewed, or takes it back and gets none.
    async fn publish_ban_request(
        &self,
        settings: &GuildSettings,
        mut request: BanRequest,
        target: &User,
        member: Option<&Member>,
        requester: &Member,
    ) -> Result<Option<BanRequest>, Failure> {
        let Some(webhook) = webhook(settings) else {
            let mut connection = self.database.get().await?;
            queries::delete_pending(&mut connection, &request).await?;
            return Ok(None);
        };

        let can_time_out = member.is_some_and(|member| !member.is_timed_out());
        let mut is_timed_out = false;
        if settings.data.ban_requests.automatically_timeout && can_time_out {
            is_timed_out = self.time_out_requested(settings, &request, requester).await;
        }
        if is_timed_out {
            let mut connection = self.database.get().await?;
            match queries::mark_timed_out(&mut connection, &request).await? {
                Some(marked) => request = marked,
                None => {
                    self.lift_requested_timeout(&request).await;
                    return Ok(None);
                }
            }
        }

        let mut variables = user_variables("requester", &requester.user);
        variables.extend(user_variables("target", target));
        variables.extend(request.variables(None));
        let posted = self
            .post_ban_request(settings, &webhook, target.id, variables)
            .await?;
        let mut connection = self.database.get().await?;
        let Some(message_id) = posted else {
            queries::delete_pending(&mut connection, &request).await?;
            drop(connection);
            if is_timed_out {
                self.lift_requested_timeout(&request).await;
            }
            return Ok(None);
        };
        let published = queries::set_review_message(&mut connection, &request, message_id).await?;
        drop(connection);
        if published.is_none() {
            self.delete_ban_request_message(settings, &webhook, message_id)
                .await;
        }
        Ok(published)
    }

    /// Posts a request's message, or gets none when that fails.
    async fn post_ban_request(
        &self,
        settings: &GuildSettings,
        webhook: &Webhook,
        target_id: UserId,
        mut variables: Object,
    ) -> Result<Option<MessageId>, Failure> {
        const KEY: &str = "ban_request.review";
        let roles = &settings.data.ban_requests.notify_roles;
        variables.extend(object!({
            "ban_request_notify_role_mentions": notify_mentions(roles),
        }));
        let place = Place {
            response_key: Some(KEY),
            ..Place::member(settings.id, target_id)
        };
        let body = match settings.render(KEY, variables)? {
            Rendered::Ready { body, .. } => with_mentions(body, roles),
            Rendered::Invalid(_) => {
                let operation = "Render a ban-request review message.";
                self.report_message(settings.id, place, operation);
                return Ok(None);
            }
            Rendered::Skipped(_) => return Ok(None),
        };
        match self.discord.post(webhook, &body, &[]).await {
            Ok(message) => Ok(Some(message.id)),
            Err(error) => {
                let place = Place {
                    target_id: None,
                    ..place
                };
                self.report(&error.into(), "Send a ban-request review message.", place);
                Ok(None)
            }
        }
    }

    /// Times out whoever a new request is about, for as long as Discord allows.
    async fn time_out_requested(
        &self,
        settings: &GuildSettings,
        request: &BanRequest,
        requester: &Member,
    ) -> bool {
        let mut variables = request.variables(None);
        variables.extend(user_variables("requester", &requester.user));
        let reason = self.audit_reason(settings, "audit_log.ban_request_timeout", variables);
        // It's cut to the longest there can be.
        let changes = json!({ "communication_disabled_until": timeout_until(Timestamp::MAX) });
        let (guild_id, id) = (settings.id, request.target_id);
        let edited = self
            .discord
            .edit_member(guild_id, id, &changes, reason.as_deref());
        match edited.await {
            Ok(_) => true,
            Err(error) => {
                let operation = "Apply the temporary ban-request timeout.";
                self.report(&error.into(), operation, Place::member(guild_id, id));
                false
            }
        }
    }

    async fn lift_requested_timeout(&self, request: &BanRequest) {
        let (guild_id, id) = (request.guild_id, request.target_id);
        let changes = json!({ "communication_disabled_until": null });
        if let Err(error) = self.discord.edit_member(guild_id, id, &changes, None).await {
            let place = Place::member(guild_id, id);
            self.report(&error.into(), "Undo a ban-request timeout.", place);
        }
    }

    async fn delete_ban_request_message(
        &self,
        settings: &GuildSettings,
        webhook: &Webhook,
        id: MessageId,
    ) {
        if let Err(error) = self.discord.delete_webhook_message(webhook, id).await {
            let operation = "Delete a reviewed ban request's message.";
            self.report(&error.into(), operation, review_place(settings));
        }
    }
}

/// Where a server reviews its ban requests, for error reports.
fn review_place(settings: &GuildSettings) -> Place<'static> {
    let webhook = settings.data.ban_requests.webhook.as_ref();
    Place {
        channel_id: webhook.and_then(|webhook| webhook.channel_id.parse().ok()),
        ..Place::server(settings.id)
    }
}
