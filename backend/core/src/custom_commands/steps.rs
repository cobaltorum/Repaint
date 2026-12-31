//! What each kind of step does.

use std::{sync::Arc, time::Duration};

use repaint_config::{
    MAX_MUTE_DURATION, MIN_MUTE_DURATION,
    custom_commands::{
        Action, ChangeMemberRoles, DeleteInfraction, GetInfractions, Lookup, ManageMessage,
        MessageChange, OnError, Plan, Punish, Punishment as Kind, Reply, Schedule, Switch,
    },
    expressions::is_truthy,
};
use repaint_database::tables::{
    AuditActorType, CustomCommandRunStatus as Status, CustomCommandSessionKind, InfractionAction,
};
use repaint_responses::{Kind as ReplyKind, Rendered};
use repaint_text::{is_permanent, parse_duration};
use serde_json::{Value, json};

use super::{
    described,
    run::{End, Flow, Run, random},
};
use crate::{
    actions::RoleChange,
    audit_log::{Action as AuditAction, Actor, Event},
    handling::Failure,
    ids::{ChannelId, MessageId, UserId},
    infractions::{
        Infraction, Person, Punishment, Undone, infraction_variables, timeout_until, until,
    },
    variables::{member_variables, with_prefix},
};

const NOT_HERE: &str = "That member isn't in this server.";
const NO_INFRACTION: &str = "That infraction doesn't exist in this server.";

/// How something a step did in Discord went.
#[derive(Default)]
struct Done {
    /// Why it didn't work.
    error: Option<String>,
    infraction: Option<Infraction>,
    message_id: Option<MessageId>,
}

impl Done {
    fn error(message: &str) -> Self {
        Self {
            error: Some(message.to_owned()),
            ..Self::default()
        }
    }
}

impl<'a> Run<'a> {
    pub(super) async fn step(&mut self, plan: &'a Plan, path: &str) -> Result<Flow, End> {
        match &plan.step.action {
            Action::Reply(step) => self.reply(plan, step).await?,
            Action::Fail(_) => {
                if let Some(body) = self.message(plan)? {
                    self.count_message()?;
                    let replier = self.start.replier;
                    replier.answer_with(body, None, ReplyKind::Error).await?;
                }
                let why = "A Fail step ended the command.".to_owned();
                return Err(End::Ended(Status::Failed, why));
            }
            Action::Stop(_) => return Ok(Flow::Stop),
            Action::SendMessage(_) => self.send_message(plan).await?,
            Action::SetVariable(step) => {
                let value = self.evaluate(plan, "value")?;
                self.values.insert(format!("vars.{}", step.name), value);
            }
            Action::If(_) => {
                let is_true = is_truthy(&self.evaluate(plan, "condition")?);
                let name = if is_true { "then" } else { "else" };
                let path = format!("{path}.{name}");
                return self.branch(plan, usize::from(!is_true), path).await;
            }
            Action::Switch(step) => return self.switch(plan, step, path).await,
            Action::GetMember(_) => self.get_member(plan).await?,
            Action::GetInfractions(step) => self.get_infractions(plan, step).await?,
            Action::Punish(step) => self.punish(plan, step).await?,
            Action::AddRoles(step) => self.change_roles(plan, step, RoleChange::Add).await?,
            Action::RemoveRoles(step) => self.change_roles(plan, step, RoleChange::Remove).await?,
            Action::Wait(step) => {
                let time = u64::try_from(step.delay_ms).unwrap_or_default();
                self.wait(Duration::from_millis(time)).await;
            }
            Action::Prompt(step) => return self.prompt(plan, step, path).await,
            Action::Schedule(step) => self.schedule(step, path).await?,
            Action::ForEach(step) => return self.for_each(plan, step, path, 0).await,
            Action::Repeat(step) => return self.repeat(plan, step, path, 0).await,
            Action::Leaderboard(step) => self.rank(plan, step).await?,
            Action::Lookup(step) => self.look_up(plan, step)?,
            Action::Remember(step) => self.remember(plan, step).await?,
            Action::Recall(step) => self.recall(plan, step).await?,
            Action::Forget(step) => self.forget(plan, step).await?,
            Action::DirectMessage(step) => self.act(plan, step.on_error).await?,
            Action::ManageMessage(step) => self.act(plan, step.on_error).await?,
            Action::EditMessage(step) => self.act(plan, step.on_error).await?,
            Action::SetNickname(step) => self.act(plan, step.on_error).await?,
            Action::Timeout(step) => self.act(plan, step.on_error).await?,
            Action::UpdateInfraction(step) => self.act(plan, step.on_error).await?,
            Action::DeleteInfraction(step) => self.act(plan, step.on_error).await?,
        }
        Ok(Flow::Continue)
    }

    async fn reply(&mut self, plan: &Plan, step: &Reply) -> Result<(), End> {
        let mut id = None;
        if let Some(body) = self.message(plan)? {
            self.count_message()?;
            let replier = self.start.replier;
            let sent = replier.answer_with(body, step.ephemeral, ReplyKind::Normal);
            id = Some(sent.await?);
        }
        self.set(plan, [("message.id", json!(id))]);
        Ok(())
    }

    async fn send_message(&mut self, plan: &Plan) -> Result<(), End> {
        let channel_id: ChannelId = self.id(plan, "channel", "channel")?;
        let mut id = None;
        if let Some(body) = self.message(plan)? {
            self.count_message()?;
            self.count_action()?;
            let (discord, guild_id) = (&self.start.app.discord, self.start.settings.id);
            if discord.channel(guild_id, channel_id).await?.is_none() {
                return Err(End::errored(format!(
                    "The channel {channel_id} isn't in this server."
                )));
            }
            let sent = discord.create_message(channel_id, &body, &[]).await;
            let sent = sent.map_err(|_| {
                End::errored(format!(
                    "Repaint couldn't send a message in <#{channel_id}>. \
                     Check its permissions there."
                ))
            })?;
            id = Some(sent.id);
        }
        self.set(plan, [("message.id", json!(id))]);
        Ok(())
    }

    async fn switch(&mut self, plan: &'a Plan, step: &Switch, path: &str) -> Result<Flow, End> {
        let value = self.evaluate(plan, "value")?;
        let is_same = |other: &Value| match (value.as_f64(), other.as_f64()) {
            // 1 and 1.0 are the same number.
            (Some(value), Some(other)) => value == other,
            _ => value == *other,
        };
        let mut cases = step.cases.iter();
        match cases.position(|case| case.values.iter().any(is_same)) {
            Some(index) => {
                let path = format!("{path}.cases.{index}.steps");
                self.branch(plan, index, path).await
            }
            None => {
                let path = format!("{path}.default");
                self.branch(plan, step.cases.len(), path).await
            }
        }
    }

    async fn get_member(&mut self, plan: &Plan) -> Result<(), End> {
        let (id, _) = self.optional_id(plan, "user")?;
        let (app, guild_id) = (self.start.app, self.start.settings.id);
        let member = match id {
            Some(id) => app.discord.member(guild_id, id).await?,
            None => None,
        };
        self.set(plan, [("found", json!(member.is_some()))]);
        if let (Some(id), Some(member)) = (&plan.step.id, member) {
            let own = member_variables("member", &app.cache, guild_id, &member);
            let own = with_prefix(own, "member_", &format!("steps.{id}.member."));
            self.values.extend(own);
        }
        Ok(())
    }

    async fn get_infractions(&mut self, plan: &Plan, step: &GetInfractions) -> Result<(), End> {
        let user_id: UserId = self.id(plan, "user", "user")?;
        let (app, guild_id) = (self.start.app, self.start.settings.id);
        let actions: Vec<_> = step.actions.iter().copied().map(action).collect();
        let found = app.latest_infractions_of(
            guild_id,
            user_id,
            &actions,
            step.include_inactive,
            step.limit,
        );
        let found = found.await?;
        let ids = found.iter().map(|infraction| infraction.executor_id);
        let people = app.people(guild_id, ids).await?;
        let entries = found.iter().filter_map(|infraction| {
            let executor = people.get(&infraction.executor_id)?;
            Some(Value::Object(app.list_entry(infraction, executor)))
        });
        let entries: Vec<_> = entries.collect();
        self.set(
            plan,
            [
                ("count", json!(found.len())),
                ("infractions", entries.into()),
            ],
        );
        Ok(())
    }

    fn look_up(&mut self, plan: &Plan, step: &Lookup) -> Result<(), End> {
        let settings = self.start.settings;
        let entries = settings.table(&step.table);
        let entry = if step.random {
            entries.get((random() * entries.len() as f64) as usize)
        } else {
            let key = self.text(plan, "key")?.to_lowercase();
            entries.iter().find(|entry| entry.key.to_lowercase() == key)
        };
        self.set(
            plan,
            [
                ("found", json!(entry.is_some())),
                ("key", json!(entry.map(|entry| &entry.key))),
                ("value", json!(entry.map(|entry| &entry.value))),
            ],
        );
        Ok(())
    }

    async fn schedule(&mut self, step: &Schedule, path: &str) -> Result<(), End> {
        let session = self.session(path, step.delay_ms(), None);
        self.save_session(CustomCommandSessionKind::Schedule, session)
            .await
    }

    async fn punish(&mut self, plan: &Plan, step: &Punish) -> Result<(), End> {
        let user_id: UserId = self.id(plan, "user", "user")?;
        let given = |text: String| (!text.is_empty()).then_some(text);
        let reason = given(self.text(plan, "reason")?);
        let expiration = given(self.text(plan, "duration")?);
        self.count_action()?;

        let (app, settings) = (self.start.app, self.start.settings);
        let is_unban = step.action == Kind::Unban;
        let works_on_anyone = is_unban || step.action == Kind::Ban;
        let mut target = None;
        if !is_unban {
            let member = app.discord.member(settings.id, user_id).await?;
            target = member.map(Person::Member);
        }
        if target.is_none() && works_on_anyone {
            let user = app.discord.user(user_id).await.ok().flatten();
            target = user.map(Person::User);
        }

        let mut outcome = None;
        if let Some(target) = target {
            let executor = Arc::clone(&self.start.executor);
            // The reason can quote a message, so the audit log names the command and keeps none.
            let actor = Actor {
                is_reason_hidden: true,
                ..self.actor()
            };
            let punishment = Punishment {
                reason,
                expiration: expiration.filter(|_| !is_unban),
                actor: Some(actor),
                ..Punishment::new(action(step.action), target, executor)
            };
            outcome = Some(app.punish(settings, punishment).await?);
        }

        let error = match &outcome {
            Some(outcome) if outcome.infraction.is_some() => None,
            Some(outcome) => Some(described(outcome.reply.message.as_ref())),
            None if works_on_anyone => Some("That user doesn't exist.".to_owned()),
            None => Some(NOT_HERE.to_owned()),
        };
        self.set(
            plan,
            [("ok", json!(error.is_none())), ("error", json!(error))],
        );
        let message = outcome.and_then(|outcome| {
            if let Some(infraction) = &outcome.infraction {
                self.set_infraction(plan, infraction);
            }
            outcome.reply.message
        });

        let Some(error) = error else {
            if let Some(message) = message.filter(|_| step.respond) {
                self.send(message, ReplyKind::Normal).await?;
            }
            return Ok(());
        };
        if step.on_error == OnError::Continue {
            return Ok(());
        }
        match message {
            Some(message) => self.send(message, ReplyKind::Error).await?,
            None => self.tell_failure(&error).await,
        }
        Err(End::Ended(Status::Failed, error))
    }

    /// Sends what one of Repaint's own commands would say.
    async fn send(&mut self, message: Rendered, kind: ReplyKind) -> Result<(), End> {
        if let Rendered::Ready { body, .. } = message {
            self.count_message()?;
            self.start.replier.answer_with(body, None, kind).await?;
        }
        Ok(())
    }

    async fn change_roles(
        &mut self,
        plan: &Plan,
        step: &ChangeMemberRoles,
        change: RoleChange,
    ) -> Result<(), End> {
        let user_id: UserId = self.id(plan, "user", "user")?;
        let (app, guild_id) = (self.start.app, self.start.settings.id);
        let member = app.discord.member(guild_id, user_id).await?;
        self.count_action()?;
        let error = match member {
            None => Some(NOT_HERE.to_owned()),
            Some(member) => {
                let reason = self.audit_reason();
                let changed = app.change_roles(guild_id, &member, change, &step.roles, &reason);
                match changed.await {
                    Ok(_) => None,
                    Err(Failure::Setting(problem)) => Some(problem.title().to_owned()),
                    Err(failure) => return Err(failure.into()),
                }
            }
        };
        self.conclude(plan, step.on_error, error).await
    }

    /// Does something in Discord, where a refusal is a result like any other.
    async fn act(&mut self, plan: &Plan, on_error: OnError) -> Result<(), End> {
        self.count_action()?;
        let action = &plan.step.action;
        let done = match self.try_to_act(plan).await {
            Err(End::Failed(Failure::Discord(_))) => Done::error(match action {
                Action::DirectMessage(_) => {
                    "Repaint couldn't message them. They may not accept direct messages."
                }
                Action::ManageMessage(_) | Action::EditMessage(_) => {
                    "Repaint couldn't change that message. It may not exist, or Repaint lacks \
                     permissions in its channel."
                }
                Action::SetNickname(_) | Action::Timeout(_) => {
                    "Repaint couldn't change that member. Their role may be above Repaint's, or \
                     Repaint lacks permissions."
                }
                _ => "Discord rejected the action.",
            }),
            done => done?,
        };
        if matches!(action, Action::DirectMessage(_)) {
            self.set(plan, [("message.id", json!(done.message_id))]);
        }
        if let Some(infraction) = &done.infraction {
            self.set_infraction(plan, infraction);
        }
        self.conclude(plan, on_error, done.error).await
    }

    async fn try_to_act(&mut self, plan: &Plan) -> Result<Done, End> {
        let (app, guild_id) = (self.start.app, self.start.settings.id);
        let discord = &app.discord;
        let reason = self.audit_reason();
        let reason = Some(reason.as_str());
        match &plan.step.action {
            Action::DirectMessage(_) => {
                let Some(body) = self.message(plan)? else {
                    return Ok(Done::default());
                };
                self.count_message()?;
                let sent = discord.message_user(self.id(plan, "user", "user")?, &body);
                return Ok(Done {
                    message_id: Some(sent.await?.id),
                    ..Done::default()
                });
            }
            Action::ManageMessage(step) => self.manage_message(plan, step).await?,
            Action::EditMessage(_) => {
                if let Some(body) = self.message(plan)? {
                    let channel_id = self.id(plan, "channel", "channel")?;
                    let id = self.id(plan, "message", "message")?;
                    discord.edit_message(channel_id, id, &body).await?;
                }
            }
            Action::SetNickname(_) => {
                let id = self.id(plan, "user", "user")?;
                let nickname = self.text(plan, "nickname")?;
                let nickname = (!nickname.is_empty()).then_some(nickname);
                let changes = json!({ "nick": nickname });
                discord.edit_member(guild_id, id, &changes, reason).await?;
            }
            Action::Timeout(_) => {
                let duration = self.text(plan, "duration")?;
                let mut ends = Value::Null;
                if !duration.is_empty() {
                    let allowed = MIN_MUTE_DURATION as f64..=MAX_MUTE_DURATION as f64;
                    let time = parse_duration(&duration).filter(|time| allowed.contains(time));
                    let Some(at) = time.and_then(until) else {
                        let problem = "Use a timeout from 1 minute to 28 days.";
                        return Ok(Done::error(problem));
                    };
                    ends = timeout_until(at);
                }
                let id = self.id(plan, "user", "user")?;
                let changes = json!({ "communication_disabled_until": ends });
                discord.edit_member(guild_id, id, &changes, reason).await?;
            }
            Action::UpdateInfraction(_) => return self.update_infraction(plan).await,
            Action::DeleteInfraction(step) => return self.delete_infraction(plan, step).await,
            _ => {}
        }
        Ok(Done::default())
    }

    async fn manage_message(&self, plan: &Plan, step: &ManageMessage) -> Result<(), End> {
        let app = self.start.app;
        let channel_id: ChannelId = self.id(plan, "channel", "channel")?;
        let id: MessageId = self.id(plan, "message", "message")?;
        let reason = self.audit_reason();
        match step.action {
            MessageChange::Delete => {
                app.deletions.announce(&[id], None);
                let deleted = app.discord.delete_message(channel_id, id, Some(&reason));
                if let Err(error) = deleted.await {
                    app.deletions.retract([id]);
                    return Err(error.into());
                }
                let guild_id = self.start.settings.id;
                app.audit.record(Event {
                    channel_id: Some(channel_id),
                    count: Some(1),
                    ..Event::new(guild_id, AuditAction::MessageDeleted, self.actor())
                });
            }
            MessageChange::Pin => app.discord.pin_message(channel_id, id, &reason).await?,
            MessageChange::Unpin => app.discord.unpin_message(channel_id, id, &reason).await?,
        }
        Ok(())
    }

    async fn update_infraction(&self, plan: &Plan) -> Result<Done, End> {
        let (app, settings) = (self.start.app, self.start.settings);
        let id = self.record_id(plan)?;
        let reason = self.text(plan, "reason")?;
        let duration = self.text(plan, "duration")?;
        let Some(mut infraction) = app.infraction(settings.id, id).await? else {
            return Ok(Done::error(NO_INFRACTION));
        };
        if !duration.is_empty() {
            let is_mute = infraction.action == InfractionAction::Mute;
            let mut expires_at = None;
            let mut is_too_long = true;
            if !is_permanent(&duration) {
                let time = parse_duration(&duration).filter(|time| *time > 0.0);
                expires_at = time.and_then(until);
                if expires_at.is_none() {
                    let problem = "Use a duration such as 1h or 7d, or permanent.";
                    return Ok(Done::error(problem));
                }
                is_too_long = time.is_some_and(|time| time > MAX_MUTE_DURATION as f64);
            }
            if is_mute && is_too_long {
                return Ok(Done::error("Mutes can last up to 28 days."));
            }
            let executor = &self.start.executor;
            infraction = app
                .set_infraction_expiration(settings, &infraction, expires_at, executor, None)
                .await?;
        }
        if !reason.is_empty() {
            let changed = app.set_infraction_reason(settings.id, id, &reason).await?;
            infraction = changed.unwrap_or(infraction);
        }
        Ok(Done {
            infraction: Some(infraction),
            ..Done::default()
        })
    }

    async fn delete_infraction(&self, plan: &Plan, step: &DeleteInfraction) -> Result<Done, End> {
        let (app, settings) = (self.start.app, self.start.settings);
        let id = self.record_id(plan)?;
        let Some(infraction) = app.infraction(settings.id, id).await? else {
            return Ok(Done::error(NO_INFRACTION));
        };
        let mut was_lifted = false;
        if step.undo {
            let (executor, reason) = (&self.start.executor, self.audit_reason());
            let undone = app.undo_punishment(settings, &infraction, executor, Some(&reason));
            was_lifted = matches!(undone.await?, Undone::Lifted);
        }
        let deleted = app.delete_infractions(settings.id, &[id]).await?;
        for infraction in &deleted {
            let event = Event::deleted(infraction, self.actor(), was_lifted, None);
            app.audit.record(event);
        }
        Ok(Done::default())
    }

    /// Saves how a step went, and ends the command if it had to work.
    async fn conclude(
        &mut self,
        plan: &Plan,
        on_error: OnError,
        error: Option<String>,
    ) -> Result<(), End> {
        self.set(
            plan,
            [("ok", json!(error.is_none())), ("error", json!(error))],
        );
        match error {
            Some(error) if on_error == OnError::Fail => {
                self.tell_failure(&error).await;
                Err(End::Ended(Status::Failed, error))
            }
            _ => Ok(()),
        }
    }

    fn set_infraction(&mut self, plan: &Plan, infraction: &Infraction) {
        if let Some(id) = &plan.step.id {
            let own = infraction_variables(infraction);
            let prefix = format!("steps.{id}.infraction.");
            self.values.extend(with_prefix(own, "infraction_", &prefix));
        }
    }

    /// Who the audit log names: the command, in its member's place.
    fn actor(&self) -> Actor {
        Actor {
            id: Some(self.start.executor.id().to_string()),
            name: Some(self.start.command.name().to_owned()),
            ..Actor::of(AuditActorType::Moderator)
        }
    }

    /// What Discord's audit log says about a change.
    fn audit_reason(&self) -> String {
        let (command, executor) = (self.start.command.name(), &self.start.executor);
        format!(
            "Custom command \"{command}\" run by {}.",
            executor.user.username
        )
    }
}

fn action(kind: Kind) -> InfractionAction {
    match kind {
        Kind::Warn => InfractionAction::Warn,
        Kind::Mute => InfractionAction::Mute,
        Kind::Kick => InfractionAction::Kick,
        Kind::Ban => InfractionAction::Ban,
        Kind::Unmute => InfractionAction::Unmute,
        Kind::Unban => InfractionAction::Unban,
    }
}
