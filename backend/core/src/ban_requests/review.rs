//! Deciding about ban requests.

use std::sync::Arc;

use repaint_database::tables::{BanRequestStatus, InfractionAction};
use repaint_responses::{Object, Rendered};
use repaint_text::trim;
use serde_json::json;
use twilight_model::guild::Permissions;

use super::{BanRequest, queries, refuse_when_off, review_place, webhook};
use crate::{
    app::App,
    audit_log::{Action, Actor, Event, Reference},
    cache::member::{Member, User},
    handling::{Failure, Interaction, Place, Reply},
    ids::GuildId,
    infractions::{Infraction, MAX_REASON_LENGTH, NewInfraction, Person, infraction_variables},
    logging::{Category, names},
    permissions::Delegated,
    settings::GuildSettings,
    variables::{member_variables, object, person_variables, user_variables},
};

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

fn can_review(member: &Member, settings: &GuildSettings) -> bool {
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
        let (guild_id, own) = (settings.id, &settings.data.ban_requests);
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
            let mut connection = self.database.get().await?;
            closed = queries::set_infraction(&mut connection, &closed, ban.id).await?;
            drop(connection);
            if let Some(at) = ban.expires_at {
                self.schedule_end(&ban, at).await?;
            }
            let executor = Person::Member(Arc::clone(reviewer));
            self.run_actions(settings, &ban, &person, &executor);
            let thresholds = self.run_thresholds(Arc::clone(settings), person, ban.clone(), false);
            self.tasks.spawn(thresholds);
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
        let (guild_id, id) = (settings.id, request.target_id);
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
        let closed = queries::resolve_about(&mut connection, settings.id, target.id, me.user.id);
        let closed = closed.await?;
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
