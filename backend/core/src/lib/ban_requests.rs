//! Moderators asking others to ban someone.

use std::sync::Arc;

use diesel::Queryable;
use jiff::Timestamp;
use repaint_config::tiers::Limit;
use repaint_database::{
    CountedTable, next_id,
    tables::{BanRequestStatus, InfractionAction},
};
use repaint_responses::{Object, Rendered, break_mass_mentions};
use repaint_text::{is_permanent, length, parse_duration, trim};
use serde_json::{Value, json};
use twilight_model::{
    guild::Permissions,
    id::marker::{GuildMarker, MessageMarker, UserMarker},
};

use crate::{
    app::App,
    lib::{
        audit_log::{Action, Actor, Event, Reference},
        cache::{Member, User},
        discord::Webhook,
        handling::{Failure, Interaction, Place, Reply},
        infractions::{
            Infraction, MAX_REASON_LENGTH, NewInfraction, Person, infraction_variables,
            timeout_until, until,
        },
        logging::{Category, names},
        permissions::Delegated,
        reviews::{notify_mentions, with_mentions},
        settings::GuildSettings,
        utils::{GuildId, MessageId, SavedId, UserId, form_title},
        variables::{iso, member_variables, object, person_variables, seconds, user_variables},
    },
};
use queries::{NewRequest, Stored};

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
        let guild_id = settings.id;
        let id = request.target_id;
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
        let guild_id = request.guild_id;
        let id = request.target_id;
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

// Deciding about ban requests.

/// How the IDs of the buttons that decide start. The decision and the request follow.
pub const BUTTONS: &str = "ban-request-action:";

/// How the ID of the form that asks why a request is denied starts. The request follows.
pub const DENY_FORM: &str = "ban-request-deny:";

/// What a reviewer decides.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Review {
    Accept,
    Deny,
    Disregard,
}

impl Review {
    pub fn read(text: &str) -> Option<Self> {
        match text {
            "accept" => Some(Self::Accept),
            "deny" => Some(Self::Deny),
            "disregard" => Some(Self::Disregard),
            _ => None,
        }
    }

    fn status(self) -> BanRequestStatus {
        match self {
            Self::Accept => BanRequestStatus::Accepted,
            Self::Deny => BanRequestStatus::Denied,
            Self::Disregard => BanRequestStatus::Disregarded,
        }
    }

    /// The end of its messages' names.
    fn key(self) -> &'static str {
        match self {
            Self::Accept => "accepted",
            Self::Deny => "denied",
            Self::Disregard => "disregarded",
        }
    }

    fn audit_action(self) -> Action {
        match self {
            Self::Accept => Action::BanRequestAccepted,
            Self::Deny => Action::BanRequestDenied,
            Self::Disregard => Action::BanRequestDisregarded,
        }
    }
}

pub fn can_review(member: &Member, settings: &GuildSettings) -> bool {
    let reviewers = &settings.data.ban_requests.reviewer_roles;
    member.roles.iter().any(|id| names(reviewers, *id))
}

impl App {
    /// Decides about a request, for whoever used its message. Denying may ask why first.
    pub async fn answer_ban_request(
        self: &Arc<Self>,
        interaction: &Interaction,
        settings: &Arc<GuildSettings>,
        id: i32,
        review: Review,
    ) -> Result<Reply, Failure> {
        if let Some(refusal) = refuse_when_off(settings, interaction.user())? {
            return Ok(refusal);
        }

        // Checked before the form too, so nobody writes a reason for nothing.
        let reviewer = &interaction.member;
        if !can_review(reviewer, settings) {
            return self.refuse_reviewer(settings, reviewer, id);
        }
        if review == Review::Deny && settings.data.ban_requests.enforce_deny_reason {
            let form = json!({
                "custom_id": format!("{DENY_FORM}{id}"),
                "title": "Deny Ban Request",
                "components": [{
                    "type": 18,
                    "label": "Reason",
                    "component": {
                        "type": 4,
                        "custom_id": "reason",
                        "style": 2,
                        "required": true,
                        "max_length": MAX_REASON_LENGTH,
                    },
                }],
            });

            self.discord.show_modal(interaction, &form).await?;
            return Ok(Reply::none());
        }

        self.discord.defer_reply(interaction, true).await?;

        self.review_ban_request(settings, id, review, reviewer, None)
            .await
    }

    fn refuse_reviewer(
        &self,
        settings: &GuildSettings,
        reviewer: &Member,
        id: i32,
    ) -> Result<Reply, Failure> {
        let mut variables = member_variables("reviewer", &self.cache, settings.id, reviewer);
        variables.extend(object!({ "ban_request_id": id }));
        settings.reply("ban_request.review_permission_denied", variables)
    }

    /// Decides about a request for one of the server's reviewers.
    pub async fn review_ban_request(
        self: &Arc<Self>,
        settings: &Arc<GuildSettings>,
        id: i32,
        review: Review,
        reviewer: &Arc<Member>,
        reason: Option<&str>,
    ) -> Result<Reply, Failure> {
        if !can_review(reviewer, settings) {
            return self.refuse_reviewer(settings, reviewer, id);
        }
        self.close_ban_request(settings, id, review, reviewer, reason)
            .await
    }

    /// Decides about a request, without asking whether they're a reviewer.
    pub async fn close_ban_request(
        self: &Arc<Self>,
        settings: &Arc<GuildSettings>,
        id: i32,
        review: Review,
        reviewer: &Arc<Member>,
        reason: Option<&str>,
    ) -> Result<Reply, Failure> {
        let guild_id = settings.id;
        let own = &settings.data.ban_requests;
        let mut variables = member_variables("reviewer", &self.cache, guild_id, reviewer);
        let refuse = |key: &str, mut variables: Object, more| {
            variables.extend(more);
            settings.reply(&format!("ban_request.{key}"), variables)
        };
        if review == Review::Accept && own.require_discord_permissions {
            let action = Delegated::Ban;
            let missing = self.missing_permission(settings, reviewer, action, None, true);
            if let Some(reason) = missing.await? {
                let more = object!({ "permission_reason": reason });
                return refuse("missing_discord_permission", variables, more);
            }
        }

        let typed = reason;
        let reason = reason.map(trim).filter(|reason| !reason.is_empty());
        let named = object!({ "ban_request_id": id });
        if review == Review::Deny && own.enforce_deny_reason && reason.is_none() {
            return refuse("review_reason_required", variables, named);
        }

        let Some(request) = self.ban_request(guild_id, id).await? else {
            return refuse("not_found", variables, named);
        };

        let (target, requester) = tokio::try_join!(
            self.known_user(request.target_id),
            self.known_user(request.requested_by)
        )?;
        variables.extend(user_variables("target", &target));
        let resolved = |request: &BanRequest| request.variables(Some(request.status.name()));
        if request.status != BanRequestStatus::Pending {
            return refuse("already_resolved", variables, resolved(&request));
        }

        // Not accepting it lifts the timeout Repaint gave, which takes what lifting one does.
        if review != Review::Accept && request.target_timed_out && own.require_discord_permissions {
            let member = self.discord.fresh_member(guild_id, target.id).await?;
            if member.is_some_and(|member| member.is_timed_out()) {
                let action = Delegated::Unmute;
                let missing = self.missing_permission(settings, reviewer, action, None, true);
                if let Some(reason) = missing.await? {
                    let more = object!({ "permission_reason": reason });
                    return refuse("close_missing_discord_permission", variables, more);
                }
            }
        }

        let mut member = None;
        if review == Review::Accept {
            member = self.discord.member(guild_id, target.id).await?;
            let myself = self.myself(guild_id).await?;
            let is_above = |member: &Member| {
                self.cache.outranks(guild_id, reviewer, member)
                    && self.cache.outranks(guild_id, &myself, member)
            };
            let permissions = self.cache.permissions(guild_id, &myself);

            if !member.as_deref().is_none_or(is_above)
                || !permissions.contains(Permissions::BAN_MEMBERS)
            {
                return refuse("accept_failed", variables, request.variables(None));
            }
        }

        let mut connection = self.database.get().await?;
        let status = review.status();
        let closed =
            queries::close(&mut connection, &request, status, reviewer.id(), reason).await?;
        drop(connection);

        let Some(mut closed) = closed else {
            let latest = self.ban_request(guild_id, id).await?.unwrap_or(request);
            return refuse("already_resolved", variables, resolved(&latest));
        };

        let request_variables = user_variables("requester", &requester);
        let mut infraction = None;

        if review == Review::Accept {
            let person = member.map_or_else(|| Person::User(Arc::clone(&target)), Person::Member);
            let mut own = variables.clone();
            own.extend(request_variables.clone());
            let banned = self.ban_requested(settings, &closed, &person, reviewer, own);
            let Some(ban) = banned.await? else {
                return refuse("accept_failed", variables, request.variables(None));
            };

            closed = self
                .finish_ban(settings, &closed, &ban, person, reviewer)
                .await?;
            infraction = Some(ban);
        } else if closed.target_timed_out {
            // They may have left, or a moderator lifted it already.
            let changes = json!({ "communication_disabled_until": null });
            let lifted = self
                .discord
                .edit_member(guild_id, target.id, &changes, None);
            let _ = lifted.await;
        }

        self.audit.record(Event {
            target_id: Some(target.id),
            reference: Some(Reference::BanRequest(closed.id)),
            // A denial's reason is the reviewer's own words.
            reason: typed.filter(|_| review == Review::Deny).map(str::to_owned),
            ..Event::new(
                guild_id,
                review.audit_action(),
                Actor::moderator(reviewer.id()),
            )
        });

        variables.extend(request_variables);
        variables.extend(closed.variables(Some(status.name())));
        let shown = self.show_ban_request_review(settings, &closed, review, variables.clone());
        let logged = self.send_log(
            settings,
            Category::BanRequests,
            "logging.ban_request_reviewed",
            variables.clone(),
            &[],
        );

        let is_told = review != Review::Disregard && own.notify_requester;
        let told = async {
            if is_told {
                self.tell_ban_requester(settings, variables.clone()).await;
            }
        };
        tokio::join!(shown, logged, told);

        if let Some(infraction) = infraction {
            variables.extend(infraction_variables(&infraction));
        }

        settings.reply(&format!("ban_request.{}", review.key()), variables)
    }

    /// Links a ban to the request that asked for it, and does what follows any ban.
    async fn finish_ban(
        self: &Arc<Self>,
        settings: &Arc<GuildSettings>,
        closed: &BanRequest,
        ban: &Infraction,
        person: Person,
        reviewer: &Arc<Member>,
    ) -> Result<BanRequest, Failure> {
        let mut connection = self.database.get().await?;
        let closed = queries::set_infraction(&mut connection, closed, ban.id).await?;
        drop(connection);

        if let Some(at) = ban.expires_at {
            self.schedule_end(ban, at).await?;
        }

        let executor = Person::Member(Arc::clone(reviewer));
        self.run_actions(settings, ban, &person, &executor);
        let thresholds = self.run_thresholds(Arc::clone(settings), person, ban.clone(), false);
        self.tasks.spawn(thresholds);

        Ok(closed)
    }

    async fn ban_request(&self, guild_id: GuildId, id: i32) -> Result<Option<BanRequest>, Failure> {
        let mut connection = self.database.get().await?;
        Ok(queries::find(&mut connection, guild_id, id).await?)
    }

    /// Bans whoever an accepted request is about. When that fails, the request waits again.
    ///
    /// # Arguments
    ///
    /// * `variables` - Describe the requester, the reviewer and the target.
    async fn ban_requested(
        &self,
        settings: &GuildSettings,
        request: &BanRequest,
        target: &Person,
        reviewer: &Member,
        mut variables: Object,
    ) -> Result<Option<Infraction>, Failure> {
        let guild_id = settings.id;
        let id = request.target_id;
        let own = &settings.data.ban_requests;
        let infraction = self
            .store_infraction(NewInfraction {
                guild_id,
                target_id: id,
                executor_id: reviewer.id(),
                created_at: None,
                action: InfractionAction::Ban,
                reason: request.reason.as_deref(),
                expires_at: request.expires_at,
                flag: None,
                threshold_key: None,
                threshold_basis: None,
                audit_log_id: None,
            })
            .await?;

        variables.extend(request.variables(Some(request.status.name())));
        variables.extend(infraction_variables(&infraction));

        // Someone who already left isn't told that they're banned. The rest have to be told
        // before they're gone.
        if own.notify_target && target.member().is_some() {
            let key = "ban_request.target_notify";
            if let Rendered::Ready { body, .. } = settings.render(key, variables.clone())?
                && let Err(error) = self.discord.message_user(id, &body).await
                && !error.is_unreachable_user()
            {
                let place = Place {
                    response_key: Some(key),
                    ..Place::member(guild_id, id)
                };
                let operation = "Notify the target of an accepted ban request.";
                self.report(&error.into(), operation, place);
            }
        }

        let reason = self.audit_reason(settings, "audit_log.ban_request_ban", variables);
        let seconds = own.delete_message_seconds.unwrap_or_default();
        let banned = self
            .discord
            .create_ban(guild_id, id, seconds, reason.as_deref());

        if let Err(error) = banned.await {
            let operation = "Ban a user after accepting a ban request.";
            self.report(&error.into(), operation, Place::member(guild_id, id));
            self.delete_infractions(guild_id, &[infraction.id]).await?;
            let mut connection = self.database.get().await?;
            queries::reopen(&mut connection, request).await?;
            return Ok(None);
        }

        let actor = Actor::moderator(reviewer.id());
        self.audit.record(Event::punished(&infraction, actor));

        Ok(Some(infraction))
    }

    /// Shows in a request's message what was decided, or deletes it if the server wants that.
    async fn show_ban_request_review(
        &self,
        settings: &GuildSettings,
        request: &BanRequest,
        review: Review,
        variables: Object,
    ) {
        let (Some(webhook), Some(id)) = (webhook(settings), request.review_message_id) else {
            return;
        };
        if settings.data.ban_requests.delete_submission_on_review {
            return self
                .delete_ban_request_message(settings, &webhook, id.0)
                .await;
        }

        let key = format!("ban_request.reviewed_{}", review.key());
        let operation = "Update a ban request's review message.";
        let edited = self.edit_review(settings, &webhook, id.0, &key, variables, operation);

        if let Err(failure) = edited.await {
            let operation = "Deliver a ban-request review response.";
            self.report(&failure, operation, review_place(settings));
        }
    }

    /// Tells whoever asked for a ban how it went, where the server wants that.
    async fn tell_ban_requester(&self, settings: &GuildSettings, variables: Object) {
        const KEY: &str = "ban_request.requester_notify";
        let category = Category::BanRequestResults;
        if !category.webhooks(&settings.data.logging).is_empty() {
            self.send_log(settings, category, KEY, variables, &[]).await;
            return;
        }
        let Some(webhook) = webhook(settings) else {
            return;
        };

        let sent = async {
            if let Rendered::Ready { body, .. } = settings.render(KEY, variables)? {
                self.discord.post(&webhook, &body, &[]).await?;
            }
            Ok::<_, Failure>(())
        };

        if let Err(failure) = sent.await {
            let operation = "Deliver a ban-request review response.";
            self.report(&failure, operation, review_place(settings));
        }
    }

    /// Closes the requests about someone who was banned another way.
    pub async fn resolve_ban_requests(
        &self,
        settings: &GuildSettings,
        target: &User,
    ) -> Result<(), Failure> {
        const KEY: &str = "ban_request.auto_resolved";
        let Some(me) = self.cache.me() else {
            return Ok(());
        };

        let mut connection = self.database.get().await?;
        let closed =
            queries::resolve_about(&mut connection, settings.id, target.id, me.user.id).await?;
        drop(connection);

        for request in &closed {
            self.audit.record(Event {
                target_id: Some(request.target_id),
                reference: Some(Reference::BanRequest(request.id)),
                note: Some("Its member was banned elsewhere".to_owned()),
                ..Event::new(settings.id, Action::BanRequestClosed, Actor::repaint())
            });
        }

        for request in &closed {
            let Ok(Some(requester)) = self.discord.user(request.requested_by).await else {
                continue;
            };

            let mut variables = user_variables("requester", &requester);
            variables.extend(user_variables("target", target));
            variables.extend(request.variables(Some("Resolved")));
            let mut logged = variables.clone();
            logged.extend(person_variables("reviewer", &me.user));
            let category = Category::BanRequests;
            self.send_log(
                settings,
                category,
                "logging.ban_request_reviewed",
                logged,
                &[],
            )
            .await;

            let (Some(webhook), Some(id)) = (webhook(settings), request.review_message_id) else {
                continue;
            };
            if settings.data.ban_requests.delete_submission_on_review {
                self.delete_ban_request_message(settings, &webhook, id.0)
                    .await;
                continue;
            }

            let operation = "Resolve a ban request's review message after a ban.";

            // The message may be gone, which leaves nothing to change.
            let _ = self
                .edit_review(settings, &webhook, id.0, KEY, variables, operation)
                .await;
        }

        Ok(())
    }
}

mod queries {
    use diesel::{ExpressionMethods, OptionalExtension, QueryDsl, QueryResult, dsl::now};
    use diesel_async::{AsyncConnection, AsyncPgConnection, RunQueryDsl};
    use jiff::Timestamp;
    use repaint_database::{
        Database, Error,
        tables::{BanRequestStatus, ban_request},
    };

    use super::BanRequest;
    use crate::lib::utils::{self, GuildId, MessageId, UserId};

    /// What came of storing a request.
    pub enum Stored {
        New(BanRequest),
        /// One about the same user still waits.
        Existing(BanRequest),
        /// As many as the server's plan allows wait.
        Full,
    }

    pub struct NewRequest<'a> {
        pub id: i32,
        pub guild_id: GuildId,
        pub target_id: UserId,
        pub requested_by: UserId,
        pub expires_at: Option<Timestamp>,
        pub reason: Option<&'a str>,
    }

    /// Saves a request, unless there's one about the same user or too many wait.
    pub async fn store(
        database: &Database,
        new: NewRequest<'_>,
        limit: i64,
    ) -> Result<Stored, Error> {
        let mut connection = database.get().await?;
        let guild_id = new.guild_id.to_string();
        let target_id = new.target_id.to_string();
        let stored = connection
            .transaction(async |connection| {
                utils::lock_key(connection, &format!("{guild_id}:{target_id}")).await?;
                let pending = || {
                    ban_request::table
                        .filter(ban_request::guild_id.eq(&guild_id))
                        .filter(ban_request::status.eq(BanRequestStatus::Pending))
                };
                let existing = pending()
                    .filter(ban_request::target_id.eq(&target_id))
                    .first(connection)
                    .await
                    .optional()?;
                if let Some(existing) = existing {
                    return Ok(Stored::Existing(existing));
                }

                // This keeps two new requests from both passing the limit.
                utils::lock_key(connection, &format!("ban_requests:{guild_id}")).await?;
                let count: i64 = pending().count().get_result(connection).await?;
                if count >= limit {
                    return Ok(Stored::Full);
                }

                let row = (
                    ban_request::id.eq(new.id),
                    ban_request::guild_id.eq(&guild_id),
                    ban_request::target_id.eq(&target_id),
                    ban_request::requested_by.eq(new.requested_by.to_string()),
                    ban_request::expires_at.eq(new.expires_at),
                    ban_request::reason.eq(new.reason),
                );

                diesel::insert_into(ban_request::table)
                    .values(row)
                    .get_result(connection)
                    .await
                    .map(Stored::New)
            })
            .await?;

        Ok(stored)
    }

    pub async fn find(
        connection: &mut AsyncPgConnection,
        guild_id: GuildId,
        id: i32,
    ) -> QueryResult<Option<BanRequest>> {
        ban_request::table
            .filter(ban_request::guild_id.eq(guild_id.to_string()))
            .filter(ban_request::id.eq(id))
            .first(connection)
            .await
            .optional()
    }

    /// The request's row, if it still waits.
    macro_rules! pending {
        ($request:expr) => {
            ban_request::table
                .filter(ban_request::guild_id.eq($request.guild_id.to_string()))
                .filter(ban_request::id.eq($request.id))
                .filter(ban_request::status.eq(BanRequestStatus::Pending))
        };
    }

    pub async fn delete_pending(
        connection: &mut AsyncPgConnection,
        request: &BanRequest,
    ) -> QueryResult<usize> {
        diesel::delete(pending!(request)).execute(connection).await
    }

    /// Notes that Repaint timed the target out, or gets none when the request was closed meanwhile.
    pub async fn mark_timed_out(
        connection: &mut AsyncPgConnection,
        request: &BanRequest,
    ) -> QueryResult<Option<BanRequest>> {
        diesel::update(pending!(request))
            .set(ban_request::target_timed_out.eq(true))
            .get_result(connection)
            .await
            .optional()
    }

    /// Saves where a request is reviewed, or gets none when it was closed meanwhile.
    pub async fn set_review_message(
        connection: &mut AsyncPgConnection,
        request: &BanRequest,
        id: MessageId,
    ) -> QueryResult<Option<BanRequest>> {
        diesel::update(pending!(request))
            .set(ban_request::review_message_id.eq(id.to_string()))
            .get_result(connection)
            .await
            .optional()
    }

    /// Closes a request, or gets none when someone else did first.
    pub async fn close(
        connection: &mut AsyncPgConnection,
        request: &BanRequest,
        status: BanRequestStatus,
        reviewer_id: UserId,
        reason: Option<&str>,
    ) -> QueryResult<Option<BanRequest>> {
        diesel::update(pending!(request))
            .set((
                ban_request::status.eq(status),
                ban_request::review_reason.eq(reason),
                ban_request::resolved_by.eq(reviewer_id.to_string()),
                ban_request::resolved_at.eq(now),
            ))
            .get_result(connection)
            .await
            .optional()
    }

    /// Opens an accepted request again, since its ban failed.
    pub async fn reopen(
        connection: &mut AsyncPgConnection,
        request: &BanRequest,
    ) -> QueryResult<usize> {
        diesel::update(ban_request::table)
            .filter(ban_request::guild_id.eq(request.guild_id.to_string()))
            .filter(ban_request::id.eq(request.id))
            .filter(ban_request::status.eq(BanRequestStatus::Accepted))
            .set((
                ban_request::status.eq(BanRequestStatus::Pending),
                ban_request::review_reason.eq(None::<String>),
                ban_request::resolved_by.eq(None::<String>),
                ban_request::resolved_at.eq(None::<Timestamp>),
            ))
            .execute(connection)
            .await
    }

    pub async fn set_infraction(
        connection: &mut AsyncPgConnection,
        request: &BanRequest,
        infraction_id: i32,
    ) -> QueryResult<BanRequest> {
        diesel::update(ban_request::table)
            .filter(ban_request::guild_id.eq(request.guild_id.to_string()))
            .filter(ban_request::id.eq(request.id))
            .set(ban_request::infraction_id.eq(infraction_id))
            .get_result(connection)
            .await
    }

    /// Closes every request about someone who was banned another way.
    pub async fn resolve_about(
        connection: &mut AsyncPgConnection,
        guild_id: GuildId,
        target_id: UserId,
        own_id: UserId,
    ) -> QueryResult<Vec<BanRequest>> {
        diesel::update(ban_request::table)
            .filter(ban_request::guild_id.eq(guild_id.to_string()))
            .filter(ban_request::target_id.eq(target_id.to_string()))
            .filter(ban_request::status.eq(BanRequestStatus::Pending))
            .set((
                ban_request::status.eq(BanRequestStatus::Resolved),
                ban_request::review_reason.eq("Resolved automatically from a user ban."),
                ban_request::resolved_by.eq(own_id.to_string()),
                ban_request::resolved_at.eq(now),
            ))
            .get_results(connection)
            .await
    }
}
