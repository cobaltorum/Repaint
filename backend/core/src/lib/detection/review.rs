//! What moderators do with a case: they give their verdict, delete what was flagged, or punish its
//! member.

use std::{
    collections::{BTreeMap, BTreeSet, HashMap},
    sync::Arc,
};

use diesel::{BoolExpressionMethods, ExpressionMethods, JoinOnDsl, QueryDsl};
use diesel_async::RunQueryDsl;
use repaint_database::{
    parse_record_id,
    tables::{
        DetectionActionStatus, DetectionActionType, DetectionCaseEventType, DetectionCaseStatus,
        DetectionSubjectType, InfractionAction, MessageDeletionSource, detection_action,
        detection_case, detection_case_event, detection_case_signal, detection_signal,
    },
};
use repaint_responses::{Kind, Rendered};
use repaint_service::log;
use repaint_text::trim;
use serde_json::{Value, json};
use twilight_model::guild::Permissions;

use super::{
    Actor, Case, Confirmation, ReviewResult,
    actions::{CASE_WORK, Changes, MESSAGES_DELETED, flagged_messages, is_forbidden},
    alerts::{DELETED_OUTSIDE, deleted_ids, is_reviewable},
};
use crate::{
    app::App,
    lib::{
        audit_log::{self, Event, Reference},
        cache::Member,
        deletions::Deleted,
        handling::{Failure, Interaction, Place, Reply, find_command},
        infractions::{Person, Punishment, parse_action, punish},
        logging::names,
        reports::punish_form,
        settings::GuildSettings,
        utils::{ChannelId, GuildId, MessageId, UserId},
        variables::object,
    },
};

/// How the IDs of the forms that ask how to punish a case's member start. The punishment and the
/// case follow.
pub const CASE_PUNISH_FORM: &str = "detection-punish:";

/// Where a moderator reviews a case.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Surface {
    Alert,
    Dashboard,
}

impl Surface {
    fn name(self) -> &'static str {
        match self {
            Self::Alert => "alert",
            Self::Dashboard => "dashboard",
        }
    }
}

/// What to tell a moderator.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CaseReply {
    pub is_done: bool,
    pub text: String,
}

/// Why a moderator can't do something with a case.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Refusal {
    NotReviewer,
    NotFound,
    Closed,
    Changed,
    NothingToDelete,
    NoMember,
    NotAllowed,
    Left,
}

impl From<Refusal> for CaseReply {
    fn from(refusal: Refusal) -> Self {
        let text = match refusal {
            Refusal::NotReviewer => {
                "Only server admins and AI Auto Moderation's reviewer roles can review cases."
            }
            Refusal::NotFound => "This case no longer exists.",
            Refusal::Closed => "This case was already reviewed.",
            Refusal::Changed => {
                "Something you haven't been shown joined this case. Check it again."
            }
            Refusal::NothingToDelete => "This case has no flagged messages to delete.",
            Refusal::NoMember => "This case has no member to punish.",
            Refusal::NotAllowed => {
                "You can't give that punishment: its command is turned off, or you can't use it or \
                 lack its permission."
            }
            Refusal::Left => "They've left the server, so only a ban can reach them.",
        };
        Self {
            is_done: false,
            text: text.to_owned(),
        }
    }
}

/// What a moderator chose on a case's alert.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CaseAction {
    Confirm,
    Dismiss,
    DeleteMessages,
    Punish(InfractionAction),
}

impl CaseAction {
    pub fn read(text: &str) -> Option<Self> {
        Some(match text {
            "confirm" => Self::Confirm,
            "dismiss" => Self::Dismiss,
            "delete_messages" => Self::DeleteMessages,
            text => Self::Punish(punishment(text)?),
        })
    }
}

/// Reads a punishment that can be given for a case.
fn punishment(text: &str) -> Option<InfractionAction> {
    parse_action(text).filter(|action| {
        matches!(
            action,
            InfractionAction::Warn
                | InfractionAction::Mute
                | InfractionAction::Kick
                | InfractionAction::Ban
        )
    })
}

fn messages(count: usize) -> String {
    log::plural(count as u64, "message", "messages")
}

fn changed(case_id: i32) -> Changes {
    Changes {
        changed: BTreeSet::from([case_id]),
        ..Changes::default()
    }
}

impl App {
    /// Whether someone may review cases.
    pub fn can_review_cases(&self, settings: &GuildSettings, member: &Member) -> bool {
        let guild = self.cache.guild(settings.id);
        let reviewers = &settings.data.detection.reviewer_roles;
        guild.is_some_and(|guild| guild.owner_id == member.id())
            || self
                .cache
                .permissions(settings.id, member)
                .contains(Permissions::ADMINISTRATOR)
            || member.roles.iter().any(|id| names(reviewers, *id))
    }

    /// Finds a case that someone may still review.
    async fn reviewable_case(
        &self,
        settings: &GuildSettings,
        reviewer: &Member,
        case_id: i32,
    ) -> Result<Result<Case, Refusal>, Failure> {
        if !self.can_review_cases(settings, reviewer) {
            return Ok(Err(Refusal::NotReviewer));
        }
        let found = self.find_case(settings.id, case_id).await?;
        Ok(match found {
            None => Err(Refusal::NotFound),
            Some(case) if !is_reviewable(case.status) => Err(Refusal::Closed),
            Some(case) => Ok(case),
        })
    }

    /// Takes a moderator's verdict, and waits until what follows from it ran.
    ///
    /// # Arguments
    ///
    /// * `confirmation` - What they saw of the case. An alert shows all of it.
    pub async fn review_case(
        self: &Arc<Self>,
        settings: &Arc<GuildSettings>,
        reviewer: &Member,
        case_id: i32,
        is_confirmed: bool,
        confirmation: Option<&Confirmation>,
    ) -> Result<CaseReply, Failure> {
        if !self.can_review_cases(settings, reviewer) {
            return Ok(Refusal::NotReviewer.into());
        }
        let result = self
            .store_verdict(settings, case_id, reviewer.id(), is_confirmed, confirmation)
            .await?;
        let case = match result {
            ReviewResult::NotFound => return Ok(Refusal::NotFound.into()),
            ReviewResult::Changed => return Ok(Refusal::Changed.into()),
            ReviewResult::AlreadyClosed(_) => None,
            ReviewResult::Reviewed(case) => Some(case),
        };
        if let Some(case) = &case {
            let action = if is_confirmed {
                audit_log::Action::CaseConfirmed
            } else {
                audit_log::Action::CaseDismissed
            };
            let actor = audit_log::Actor::moderator(reviewer.id());
            self.audit.record(Event {
                target_id: case.member_id.as_ref().and_then(|id| id.parse().ok()),
                reference: Some(Reference::Case(case_id)),
                ..Event::new(settings.id, action, actor)
            });
        }
        // Even one that someone else closed first may have an alert that fell behind.
        self.settle_cases(settings.id, changed(case_id)).await;
        if case.is_none() {
            return Ok(Refusal::Closed.into());
        }
        let text = if is_confirmed {
            "The case is confirmed. Its alert shows what ran."
        } else {
            "Marked as a false positive. What AI Auto Moderation did is being undone where it can \
             be."
        };
        Ok(CaseReply {
            is_done: true,
            text: text.to_owned(),
        })
    }

    /// Whether members can all see a channel and delete messages there.
    pub async fn can_all_delete(
        &self,
        guild_id: GuildId,
        channel_id: ChannelId,
        members: &[&Member],
    ) -> Result<bool, Failure> {
        match self.discord.channel(guild_id, channel_id).await {
            Ok(Some(_)) => {}
            Ok(None) => return Ok(false),
            Err(error) if is_forbidden(&error) => return Ok(false),
            Err(error) => return Err(error.into()),
        }
        let needed = Permissions::VIEW_CHANNEL | Permissions::MANAGE_MESSAGES;
        Ok(members.iter().all(|member| {
            let own = self.cache.channel_permissions(guild_id, channel_id, member);
            own.is_some_and(|own| own.contains(needed))
        }))
    }

    /// Deletes a case's flagged messages where both the moderator and Repaint can.
    pub async fn delete_case_messages(
        self: &Arc<Self>,
        settings: &Arc<GuildSettings>,
        reviewer: &Member,
        case_id: i32,
        surface: Surface,
    ) -> Result<CaseReply, Failure> {
        use {detection_case_signal as link, detection_signal as signal};

        let guild_id = settings.id;
        if let Err(refusal) = self.reviewable_case(settings, reviewer, case_id).await? {
            return Ok(refusal.into());
        }
        let on_link = link::guild_id
            .eq(signal::guild_id)
            .and(link::signal_id.eq(signal::id));
        let mut connection = self.database.get().await?;
        let flagged: Vec<(String, Option<String>)> = signal::table
            .inner_join(link::table.on(on_link))
            .filter(link::guild_id.eq(guild_id.to_string()))
            .filter(link::case_id.eq(case_id))
            .filter(signal::subject_type.eq(DetectionSubjectType::Message))
            .select((signal::subject_id, signal::channel_id))
            .load(&mut connection)
            .await?;
        drop(connection);
        let flagged = flagged.iter();
        let flagged =
            flagged_messages(flagged.map(|(id, channel)| (id.as_str(), channel.as_deref())));
        if flagged.is_empty() {
            return Ok(Refusal::NothingToDelete.into());
        }

        let myself = self.myself(guild_id).await?;
        let mut deleted: Vec<MessageId> = Vec::new();
        let (mut gone, mut not_allowed, mut failed) = (0, 0, 0);
        for (id, channel_id) in flagged {
            let members = [reviewer, &*myself];
            if !self.can_all_delete(guild_id, channel_id, &members).await? {
                not_allowed += 1;
                continue;
            }
            match self.delete_flagged(guild_id, channel_id, id).await {
                Ok(is_new) => {
                    deleted.push(id);
                    gone += usize::from(!is_new);
                }
                Err(error) if is_forbidden(&error) => not_allowed += 1,
                Err(error) => {
                    failed += 1;
                    self.report(&error.into(), CASE_WORK, Place::server(guild_id));
                }
            }
        }
        if !deleted.is_empty() {
            let action = audit_log::Action::MessageDeleted;
            let actor = audit_log::Actor::moderator(reviewer.id());
            self.audit.record(Event {
                reference: Some(Reference::Case(case_id)),
                count: Some(deleted.len() as i32),
                ..Event::new(guild_id, action, actor)
            });
        }
        let data = json!({
            "action": "delete",
            "through": surface.name(),
            "message_ids": deleted,
            "not_allowed": not_allowed,
            "failed": failed,
        });
        let actor = Actor::moderator(reviewer.id());
        self.note_on_case(settings, case_id, &actor, data).await?;
        self.settle_cases(guild_id, changed(case_id)).await;

        let mut lines = Vec::new();
        let count = deleted.len() - gone;
        if count > 0 {
            lines.push(format!("Deleted {}.", messages(count)));
        }
        if gone > 0 {
            lines.push(format!("{} had already been deleted.", messages(gone)));
        }
        if not_allowed > 0 {
            lines.push(format!(
                "{} left where you or Repaint can't manage messages, or can't see the channel.",
                messages(not_allowed)
            ));
        }
        if failed > 0 {
            let messages = messages(failed);
            lines.push(format!("{messages} couldn't be deleted. Try again."));
        }
        Ok(CaseReply {
            is_done: not_allowed == 0 && failed == 0,
            text: lines.join("\n"),
        })
    }

    /// Checks whether someone may punish a case's member, and finds who that is.
    async fn check_case_punishment(
        &self,
        settings: &GuildSettings,
        reviewer: &Member,
        case_id: i32,
        action: InfractionAction,
        surface: Surface,
    ) -> Result<Result<UserId, Refusal>, Failure> {
        let case = match self.reviewable_case(settings, reviewer, case_id).await? {
            Ok(case) => case,
            Err(refusal) => return Ok(Err(refusal)),
        };
        let Some(member_id) = case.member_id.and_then(|id| id.parse().ok()) else {
            return Ok(Err(Refusal::NoMember));
        };
        let may_punish = match surface {
            Surface::Alert => match find_command(&action.name().to_lowercase()) {
                Some(command) => self.may_use(settings, reviewer, command).await?,
                None => false,
            },
            // No command runs from the dashboard, so its permission in Discord stands in.
            Surface::Dashboard => {
                let needed = punish::permission(action);
                let needed = needed.map_or(Permissions::ADMINISTRATOR, |(needed, _)| needed);
                let own = self.cache.permissions(settings.id, reviewer);
                own.contains(needed)
            }
        };
        Ok(if may_punish {
            Ok(member_id)
        } else {
            Err(Refusal::NotAllowed)
        })
    }

    /// Punishes a case's member for a moderator, unless that's refused.
    pub async fn punish_case_member(
        self: &Arc<Self>,
        settings: &Arc<GuildSettings>,
        reviewer: &Arc<Member>,
        case_id: i32,
        (action, reason, expiration): (InfractionAction, Option<String>, Option<String>),
        surface: Surface,
    ) -> Result<Result<punish::Outcome, CaseReply>, Failure> {
        let guild_id = settings.id;
        let checked = self.check_case_punishment(settings, reviewer, case_id, action, surface);
        let member_id = match checked.await? {
            Ok(id) => id,
            Err(refusal) => return Ok(Err(refusal.into())),
        };
        let target = match self.discord.member(guild_id, member_id).await? {
            Some(member) => Person::Member(member),
            None if action == InfractionAction::Ban => {
                Person::User(self.known_user(member_id).await?)
            }
            None => return Ok(Err(Refusal::Left.into())),
        };
        let data = Punishment {
            reason,
            expiration: expiration.filter(|_| action != InfractionAction::Kick),
            ..Punishment::new(action, target, Arc::clone(reviewer))
        };
        let outcome = self.punish(settings, data).await?;
        if outcome.infraction.is_some() {
            let data = json!({
                "action": "punish",
                "through": surface.name(),
                "punishment": action.name(),
            });
            let actor = Actor::moderator(reviewer.id());
            // They were punished, so the reply to that still goes out.
            if let Err(failure) = self.note_on_case(settings, case_id, &actor, data).await {
                let operation = "Could not record a punishment on its case.";
                self.report(&failure, operation, Place::server(guild_id));
            } else {
                self.settle_cases(guild_id, changed(case_id)).await;
            }
        }
        Ok(Ok(outcome))
    }

    /// Writes what was done into a case's history. Once all of its messages are gone, nothing
    /// proposes to delete them any more.
    async fn note_on_case(
        &self,
        settings: &Arc<GuildSettings>,
        case_id: i32,
        actor: &Actor,
        data: Value,
    ) -> Result<(), Failure> {
        use {
            detection_action as action, detection_case_event as event,
            detection_case_signal as link, detection_signal as signal,
        };

        change_cases!(self, settings, |work| {
            // Cleanup may have removed it meanwhile.
            let Some(case) = work.case(case_id).await? else {
                return Ok(());
            };
            let guild_id = &work.context.guild_id;
            let kind = DetectionCaseEventType::ModeratorAction;
            let deletes = !deleted_ids(&data).is_empty();
            work.write_event(&case, kind, actor, data).await?;
            if deletes {
                let on_link = link::guild_id
                    .eq(signal::guild_id)
                    .and(link::signal_id.eq(signal::id));
                let flagged: Vec<String> = signal::table
                    .inner_join(link::table.on(on_link))
                    .filter(link::guild_id.eq(guild_id))
                    .filter(link::case_id.eq(case_id))
                    .filter(signal::subject_type.eq(DetectionSubjectType::Message))
                    .select(signal::subject_id)
                    .load(work.connection)
                    .await?;
                let history: Vec<Value> = event::table
                    .filter(event::guild_id.eq(guild_id))
                    .filter(event::case_id.eq(case_id))
                    .filter(event::type_.eq(kind))
                    .select(event::data)
                    .load(work.connection)
                    .await?;
                let deleted: BTreeSet<_> = history.iter().flat_map(deleted_ids).collect();
                if flagged.iter().all(|id| deleted.contains(id.as_str())) {
                    diesel::update(action::table)
                        .filter(action::guild_id.eq(guild_id))
                        .filter(action::case_id.eq(case_id))
                        .filter(action::status.eq(DetectionActionStatus::Proposed))
                        .filter(action::type_.eq(DetectionActionType::DeleteContent))
                        .set((
                            action::status.eq(DetectionActionStatus::Cancelled),
                            action::error_code.eq(MESSAGES_DELETED),
                        ))
                        .execute(work.connection)
                        .await?;
                }
            }
            diesel::update(detection_case::table.find((guild_id, case_id)))
                .set(detection_case::updated_at.eq(work.context.now))
                .execute(work.connection)
                .await?;
            Ok(())
        })
    }

    /// Notes on cases that their messages were deleted without Repaint, and by whom.
    pub async fn note_outside_deletions(
        self: &Arc<Self>,
        guild_id: GuildId,
        channel_id: ChannelId,
        ids: &[MessageId],
        is_bulk: bool,
        at: i64,
    ) -> Result<(), Failure> {
        use {detection_case as case, detection_case_signal as link, detection_signal as signal};

        let settings = self.settings.guild(guild_id).await?;
        if settings.data.detection.alerts.webhook.is_none() || ids.is_empty() {
            return Ok(());
        }
        let on_link = link::guild_id
            .eq(signal::guild_id)
            .and(link::signal_id.eq(signal::id));
        let mut connection = self.database.get().await?;
        let found: Vec<(i32, String, Option<String>)> = signal::table
            .inner_join(link::table.on(on_link))
            .filter(signal::guild_id.eq(guild_id.to_string()))
            .filter(signal::subject_type.eq(DetectionSubjectType::Message))
            .filter(signal::channel_id.eq(channel_id.to_string()))
            .filter(signal::subject_id.eq_any(ids.iter().map(MessageId::to_string)))
            .select((link::case_id, signal::subject_id, signal::member_id))
            .load(&mut connection)
            .await?;
        let case_ids: BTreeSet<_> = found.iter().map(|(case_id, ..)| *case_id).collect();
        let reviewable = [DetectionCaseStatus::Open, DetectionCaseStatus::AutoResolved];
        let reviewable: Vec<i32> = case::table
            .filter(case::guild_id.eq(guild_id.to_string()))
            .filter(case::id.eq_any(case_ids))
            .filter(case::status.eq_any(reviewable))
            .select(case::id)
            .load(&mut connection)
            .await?;
        drop(connection);

        let mut known = HashMap::new();
        // Each case's deletions, by who made them.
        type Groups = Vec<((MessageDeletionSource, Option<UserId>), BTreeSet<String>)>;
        let mut cases: BTreeMap<i32, Groups> = BTreeMap::new();
        for (case_id, id, author) in found {
            let Ok(message_id) = id.parse() else {
                continue;
            };
            if !reviewable.contains(&case_id) {
                continue;
            }
            let by = match known.get(&id) {
                Some(by) => *by,
                None => {
                    let message = Deleted {
                        guild_id,
                        channel_id,
                        id: message_id,
                        author_id: author.and_then(|id| id.parse().ok()),
                        at,
                        is_bulk,
                    };
                    let by = self.attribute_deletion(message).await;
                    known.insert(id.clone(), (by.source, by.actor_id));
                    (by.source, by.actor_id)
                }
            };
            let groups = cases.entry(case_id).or_default();
            match groups.iter_mut().find(|(known, _)| *known == by) {
                Some((_, ids)) => {
                    ids.insert(id);
                }
                None => groups.push((by, BTreeSet::from([id]))),
            }
        }
        for (case_id, groups) in cases {
            for ((source, actor_id), ids) in groups {
                let moderator = actor_id.filter(|_| source != MessageDeletionSource::Bot);
                let actor = moderator.map_or(Actor::SYSTEM, Actor::moderator);
                let data = json!({
                    "action": DELETED_OUTSIDE,
                    "message_ids": ids,
                    "source": source.name(),
                    "deleted_by": actor_id,
                });
                self.note_on_case(&settings, case_id, &actor, data).await?;
            }
            self.settle_cases(guild_id, changed(case_id)).await;
        }
        Ok(())
    }

    /// Does what a moderator chose on a case's alert.
    pub async fn act_on_case(
        self: &Arc<Self>,
        interaction: &Interaction,
        settings: &Arc<GuildSettings>,
        case_id: i32,
        action: CaseAction,
    ) -> Result<Reply, Failure> {
        let reviewer = &interaction.member;
        let reply = match action {
            CaseAction::Punish(action) => {
                let surface = Surface::Alert;
                let checked =
                    self.check_case_punishment(settings, reviewer, case_id, action, surface);
                if let Err(refusal) = checked.await? {
                    return case_reply(settings, &refusal.into());
                }
                let name = action.name();
                let id = format!("{CASE_PUNISH_FORM}{name}:{case_id}");
                let title = format!("{name} Flagged Member");
                let form = punish_form(settings, id, title, action);
                self.discord.show_modal(interaction, &form).await?;
                return Ok(Reply::none());
            }
            CaseAction::DeleteMessages => {
                self.discord.defer_reply(interaction, true).await?;
                self.delete_case_messages(settings, reviewer, case_id, Surface::Alert)
                    .await?
            }
            CaseAction::Confirm | CaseAction::Dismiss => {
                self.discord.defer_reply(interaction, true).await?;
                let is_confirmed = action == CaseAction::Confirm;
                self.review_case(settings, reviewer, case_id, is_confirmed, None)
                    .await?
            }
        };
        case_reply(settings, &reply)
    }

    /// Punishes a case's member the way the form says, and offers to close the alert's case.
    pub async fn punish_from_case(
        self: &Arc<Self>,
        interaction: &Interaction,
        settings: &Arc<GuildSettings>,
    ) -> Result<Reply, Failure> {
        self.discord.defer_reply(interaction, true).await?;
        let form = interaction.custom_id.strip_prefix(CASE_PUNISH_FORM);
        let form = form.and_then(|form| {
            let (action, id) = form.split_once(':')?;
            Some((punishment(action)?, parse_record_id(id)?))
        });
        let unreadable = || Failure::Other("the form can't be read".to_owned());
        let (action, case_id) = form.ok_or_else(unreadable)?;
        let field = |name| {
            let text = interaction.field(name).map(trim);
            text.filter(|text| !text.is_empty()).map(str::to_owned)
        };
        let chosen = (action, field("reason"), field("expiration"));
        let reviewer = &interaction.member;
        let punished = self.punish_case_member(settings, reviewer, case_id, chosen, Surface::Alert);
        let reply = match punished.await? {
            Ok(outcome) => outcome.reply,
            Err(refusal) => return case_reply(settings, &refusal),
        };
        // One that was refused or failed leaves nothing to close the case for.
        let is_ready = matches!(reply.message, Some(Rendered::Ready { .. }));
        if !is_ready || reply.kind == Kind::Error {
            return Ok(reply);
        }
        let variables = object!({ "detection_case_id": case_id });
        let offer = settings.render("detection.close_offer", variables)?;
        Ok(reply.offering(offer))
    }
}

fn case_reply(settings: &GuildSettings, reply: &CaseReply) -> Result<Reply, Failure> {
    let key = if reply.is_done {
        "detection.reply_done"
    } else {
        "detection.reply_refused"
    };
    settings.reply(key, object!({ "detection_reply": reply.text }))
}
