//! What rules do about a match.

use std::sync::Arc;

use repaint_config::{
    Delivery, ReplyDelivery,
    automod::{Action, CreateInfractions, FollowUpAction, NameAction, PostMessage, SendMessage},
};
use repaint_database::tables::{AuditActorType, InfractionAction};
use repaint_responses::{Object, Rendered};
use repaint_text::parse_duration;

use super::Match;
use crate::{
    actions::RoleChange,
    app::App,
    audit_log::{self, Actor, Event},
    error_log::{Problem, Report},
    handling::{Failure, Place},
    ids::{ChannelId, MessageId},
    infractions::{Automatic, Person, until},
    logging::Category,
    nicknames::neutral_nickname,
    settings::GuildSettings,
};

/// One of a rule's actions, whichever kind of rule has it.
#[derive(Clone, Copy)]
pub enum Step<'a> {
    Delete,
    Post(&'a PostMessage),
    Alert(&'a SendMessage),
    Tell(&'a SendMessage),
    Punish(&'a CreateInfractions),
    Roles(RoleChange, &'a [String]),
    Rename,
}

macro_rules! steps {
    ($kind:ident: $($own:pat => $step:expr),*) => {
        impl<'a> From<&'a $kind> for Step<'a> {
            fn from(action: &'a $kind) -> Self {
                match action {
                    $kind::Alert(own) => Self::Alert(own),
                    $kind::DirectMessage(own) => Self::Tell(own),
                    $kind::CreateInfractions(own) => Self::Punish(own),
                    $kind::AddRoles(own) => Self::Roles(RoleChange::Add, &own.roles),
                    $kind::RemoveRoles(own) => Self::Roles(RoleChange::Remove, &own.roles),
                    $kind::SetRoles(own) => Self::Roles(RoleChange::Set, &own.roles),
                    $($own => $step,)*
                }
            }
        }
    };
}
steps!(Action: Action::Delete(_) => Self::Delete, Action::CreateMessage(own) => Self::Post(own));
steps!(FollowUpAction: FollowUpAction::CreateMessage(own) => Self::Post(own));
steps!(NameAction: NameAction::Rename(_) => Self::Rename);

impl Step<'_> {
    /// What the settings call it.
    fn name(&self) -> &'static str {
        match self {
            Self::Delete => "Delete",
            Self::Post(_) => "CreateMessage",
            Self::Alert(_) => "Alert",
            Self::Tell(_) => "DirectMessage",
            Self::Punish(_) => "CreateInfractions",
            Self::Roles(RoleChange::Add, _) => "AddRoles",
            Self::Roles(RoleChange::Remove, _) => "RemoveRoles",
            Self::Roles(RoleChange::Set, _) => "SetRoles",
            Self::Rename => "Rename",
        }
    }

    /// Whether it takes the member out of the server.
    pub fn removes(&self) -> bool {
        matches!(self, Self::Punish(own) if own.kick.is_some() || own.ban.is_some())
    }

    fn needs_member(&self) -> bool {
        matches!(self, Self::Rename | Self::Punish(_) | Self::Roles(..))
    }
}

/// Something that matched a rule.
pub struct Context<'a> {
    pub settings: &'a Arc<GuildSettings>,
    pub rule_id: &'a str,
    pub rule_name: &'a str,
    pub channel_id: Option<ChannelId>,
    pub message_id: Option<MessageId>,
    /// What messages can say about it, besides whoever it was.
    pub variables: Object,
    /// What reports say Repaint was doing when an action fails.
    pub operation: &'static str,
}

/// Whoever matched, and what has been done about it so far.
pub struct Subject {
    pub person: Person,
    /// Whether it's certain that someone who isn't a member here isn't one.
    pub is_looked_up: bool,
    pub is_deleted: bool,
}

impl Subject {
    pub fn known(person: Person) -> Self {
        Self {
            person,
            is_looked_up: true,
            is_deleted: false,
        }
    }
}

impl Context<'_> {
    fn place(&self, subject: &Subject) -> Place<'_> {
        Place {
            channel_id: self.channel_id,
            rule_id: Some(self.rule_id),
            ..Place::member(self.settings.id, subject.person.id())
        }
    }

    fn actor(&self) -> Actor {
        Actor {
            id: Some(self.rule_id.to_owned()),
            name: Some(self.rule_name.to_owned()),
            ..Actor::of(AuditActorType::Automod)
        }
    }
}

/// Describes matches on separate lines.
pub fn summary(matches: &[Match]) -> Object {
    let kinds: Vec<_> = matches.iter().map(|found| found.kind.as_str()).collect();
    let lines: Vec<_> = matches
        .iter()
        .map(|found| format!("{}: {}", found.kind, found.value))
        .collect();
    crate::variables::object!({
        "automod_trigger_types": kinds.join(", "),
        "automod_matches": super::start(&lines.join("\n")),
    })
}

impl App {
    /// Runs a rule's actions in order. One that fails is reported, and doesn't stop the rest.
    pub async fn run_steps<'a>(
        self: &Arc<Self>,
        context: &Context<'_>,
        subject: &mut Subject,
        steps: impl Iterator<Item = Step<'a>>,
    ) {
        for step in steps {
            if let Err(failure) = self.run_step(context, subject, step).await {
                let place = Place {
                    command: Some(step.name()),
                    ..context.place(subject)
                };
                self.report(&failure, context.operation, place);
            }
        }
    }

    async fn run_step(
        self: &Arc<Self>,
        context: &Context<'_>,
        subject: &mut Subject,
        step: Step<'_>,
    ) -> Result<(), Failure> {
        let guild_id = context.settings.id;
        if step.needs_member() && !subject.is_looked_up {
            let member = self.discord.member(guild_id, subject.person.id()).await?;
            if let Some(member) = member {
                subject.person = Person::Member(member);
            }
            subject.is_looked_up = true;
        }
        let reason = format!("Automod rule: {}", context.rule_name);
        match step {
            Step::Delete => {
                let place = context.channel_id.zip(context.message_id);
                if let Some((channel_id, id)) = place.filter(|_| !subject.is_deleted) {
                    self.delete_for(None, channel_id, id).await?;
                    let action = audit_log::Action::MessageDeleted;
                    self.audit.record(Event {
                        target_id: Some(subject.person.id()),
                        channel_id: Some(channel_id),
                        count: Some(1),
                        ..Event::new(guild_id, action, context.actor())
                    });
                }
                subject.is_deleted = true;
            }
            Step::Post(own) => {
                let variables = self.rule_variables(context, subject);
                let operation = "Render an automod message.";
                let body = self.rule_message(context, &own.message_id, &variables, operation)?;
                if let Some(body) = body {
                    let ReplyDelivery {
                        channel_id,
                        reference_id,
                        delete_after_ms,
                    } = own.delivery.clone();
                    let delivery = Delivery {
                        channel_id,
                        reference_id,
                        delete_after_ms,
                    };
                    self.post_action_message(guild_id, &delivery, body, &variables)
                        .await?;
                }
            }
            Step::Tell(own) => {
                let variables = self.rule_variables(context, subject);
                let operation = "Render an automod direct message.";
                let body = self.rule_message(context, &own.message_id, &variables, operation)?;
                if let Some(body) = body {
                    // Many people don't accept messages.
                    let _ = self.discord.message_user(subject.person.id(), &body).await;
                }
            }
            Step::Alert(own) => {
                let webhooks = Category::Automod.webhooks(&context.settings.data.logging);
                if webhooks.is_empty() {
                    return Ok(());
                }
                let variables = self.rule_variables(context, subject);
                let operation = "Render an automod alert.";
                let body = self.rule_message(context, &own.message_id, &variables, operation)?;
                if let Some(body) = body {
                    let place = Place {
                        rule_id: Some(context.rule_id),
                        ..Place::server(guild_id)
                    };
                    let operation = "Send an automod alert.";
                    self.post_to_webhooks(webhooks, &body, &[], place, operation)
                        .await;
                }
            }
            Step::Punish(own) => self.punish_for_rule(context, subject, own).await,
            Step::Roles(change, roles) => {
                if let Some(member) = subject.person.member() {
                    let changed = self.change_roles(guild_id, member, change, roles, &reason);
                    // Later changes build on this one, since each replaces the whole list.
                    subject.person = Person::Member(changed.await?);
                }
            }
            Step::Rename => {
                if let Some(member) = subject.person.member() {
                    let (settings, nickname) = (context.settings, neutral_nickname()?);
                    let why = format!("The name matched the \"{}\" rule.", context.rule_name);
                    let renamed = self.replace_name(settings, member, &nickname, &why, &reason);
                    if let Some(renamed) = renamed.await? {
                        subject.person = Person::Member(renamed);
                    }
                }
            }
        }
        Ok(())
    }

    fn rule_variables(&self, context: &Context<'_>, subject: &Subject) -> Object {
        let mut variables = self.describe("target", context.settings.id, &subject.person);
        variables.extend(context.variables.clone());
        variables
    }

    /// Fills in one of the server's automod messages, or none when there's nothing to send.
    fn rule_message(
        &self,
        context: &Context<'_>,
        id: &str,
        variables: &Object,
        operation: &str,
    ) -> Result<Option<Object>, Failure> {
        let settings = context.settings;
        match settings.render_automod(id, variables.clone())? {
            Some(Rendered::Ready { body, .. }) => Ok(Some(body)),
            Some(Rendered::Invalid(_)) => {
                self.errors.record(Report {
                    channel_id: context.channel_id,
                    rule_id: Some(context.rule_id),
                    ..Report::new(settings.id, Problem::InvalidResponse, operation)
                });
                Ok(None)
            }
            Some(Rendered::Skipped(_)) | None => Ok(None),
        }
    }

    async fn punish_for_rule(
        self: &Arc<Self>,
        context: &Context<'_>,
        subject: &Subject,
        chosen: &CreateInfractions,
    ) {
        let new = |action, reason, duration: Option<&str>, notify| Automatic {
            target: subject.person.clone(),
            action,
            reason,
            expires_at: duration.and_then(parse_duration).and_then(until),
            actor: context.actor(),
            delete_message_seconds: 0,
            is_notified: notify,
            // The rule has actions of its own.
            runs_actions: false,
            is_automod: true,
            threshold: None,
        };
        use InfractionAction::{Ban, Kick, Mute, Warn};
        let warn = chosen.warn.as_ref();
        let warn = warn.map(|own| {
            let duration = own.duration.as_deref();
            new(Warn, &own.reason, duration, own.notify_target)
        });
        let mute = chosen.mute.as_ref();
        let mute = mute.map(|own| new(Mute, &own.reason, Some(&own.duration), own.notify_target));
        let kick = chosen.kick.as_ref();
        let kick = kick.map(|own| new(Kick, &own.reason, None, own.notify_target));
        let ban = chosen.ban.as_ref();
        let ban = ban.map(|own| Automatic {
            delete_message_seconds: own.delete_message_seconds,
            ..new(Ban, &own.reason, own.duration.as_deref(), own.notify_target)
        });

        for punishment in [warn, mute, kick, ban].into_iter().flatten() {
            let action = punishment.action;
            if subject.person.member().is_none() && action != Ban {
                continue;
            }
            let punished = self.punish_automatically(context.settings, punishment);
            if let Err(failure) = punished.await {
                let place = Place {
                    command: Some(action.name()),
                    ..context.place(subject)
                };
                self.report(&failure, "Could not issue an automod infraction.", place);
            }
        }
    }
}
