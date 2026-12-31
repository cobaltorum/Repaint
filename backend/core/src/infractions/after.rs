//! What follows a punishment: telling its member, logging it, and what the server set to happen.

use std::{future::Future, sync::Arc};

use repaint_config::infractions::{
    InfractionAction as Action, ManagementNotification, MessageAction,
};
use repaint_database::tables::InfractionAction;
use repaint_responses::{Object, Rendered};
use repaint_service::warning;

use super::{Infraction, Person, infraction_variables, kind, log_key, queries};
use crate::{
    actions::RoleChange,
    app::App,
    discord::{DiscordError, WebhookMessage},
    handling::{Failure, Place},
    ids::{GuildId, UserId},
    logging::Category,
    settings::GuildSettings,
};

/// Discord's code for someone who shares no server with Repaint, as one who just left.
const NO_SHARED_SERVER: u64 = 50_278;

impl App {
    /// Does something about a member's punishments once all that was asked before is done.
    pub(super) fn follow_up(
        self: &Arc<Self>,
        guild_id: GuildId,
        target_id: UserId,
        work: impl Future<Output = ()> + Send + 'static,
    ) {
        let mut turn = self.following.messages.join((guild_id, target_id));
        self.tasks.spawn(async move {
            turn.come().await;
            work.await;
        });
    }

    /// Tells a member about their punishment, unless the server doesn't want that.
    ///
    /// # Arguments
    ///
    /// * `is_wanted` - What the rule that punished them says, which goes before the server's
    ///   settings.
    pub(super) async fn notify_punished(
        &self,
        settings: &GuildSettings,
        infraction: &Infraction,
        key: &str,
        variables: Object,
        is_wanted: Option<bool>,
    ) {
        let told = &settings.data.infractions.notify_target_on;
        if is_wanted.unwrap_or_else(|| told.contains(&kind(infraction.action))) {
            self.notify(settings, infraction.target_id, key, variables)
                .await;
        }
    }

    /// Tells a member that their infraction changed, unless the server doesn't want that.
    pub async fn notify_changed(
        &self,
        settings: &GuildSettings,
        target_id: UserId,
        change: ManagementNotification,
        key: &str,
        variables: Object,
    ) {
        let told = &settings.data.infractions.notify_target_on_management;
        if told.contains(&change) {
            self.notify(settings, target_id, key, variables).await;
        }
    }

    /// Tells a member that their infraction changed, and logs that.
    ///
    /// # Arguments
    ///
    /// * `name` - What the change's messages are called, such as `delete_infraction`.
    pub fn follow_change(
        self: &Arc<Self>,
        settings: &Arc<GuildSettings>,
        infraction: &Infraction,
        change: ManagementNotification,
        name: &'static str,
        variables: Object,
    ) {
        let (app, settings) = (Arc::clone(self), Arc::clone(settings));
        let target_id = infraction.target_id;
        self.tasks.spawn(async move {
            let (told, logged) = (format!("{name}.user_notify"), format!("logging.{name}"));
            let notified =
                app.notify_changed(&settings, target_id, change, &told, variables.clone());
            let category = Category::Infractions;
            let logs = app.send_log(&settings, category, &logged, variables, &[]);
            tokio::join!(notified, logs);
        });
    }

    async fn notify(&self, settings: &GuildSettings, id: UserId, key: &str, variables: Object) {
        let place = Place {
            response_key: Some(key),
            ..Place::member(settings.id, id)
        };
        const OPERATION: &str = "Render an infraction notification.";
        let body = match settings.render(key, variables) {
            Ok(Rendered::Ready { body, .. }) => body,
            Ok(Rendered::Invalid(_)) => return self.report_message(settings.id, place, OPERATION),
            Ok(Rendered::Skipped(_)) => return,
            Err(error) => {
                self.report(&error.into(), OPERATION, place);
                return;
            }
        };
        match self.discord.message_user(id, &body).await {
            Ok(_)
            | Err(DiscordError::Refused {
                code: NO_SHARED_SERVER,
                ..
            }) => {}
            Err(error) => {
                self.report(&error.into(), "Send an infraction notification.", place);
            }
        }
    }

    /// Logs a punishment, and remembers where, so its log can show evidence that's added later.
    pub(super) async fn log_punishment(
        &self,
        settings: &GuildSettings,
        infraction: &Infraction,
        variables: Object,
    ) {
        let key = log_key(infraction.action);
        let sent = self
            .send_log(settings, Category::Infractions, &key, variables, &[])
            .await;
        let mut urls = sent.iter().map(|message| link(settings.id, message));
        let Some(url) = urls.next() else { return };

        let copies: Vec<_> = urls.collect();
        let saved = async {
            let mut connection = self.database.get().await?;
            queries::set_log(&mut connection, settings.id, infraction.id, &url, &copies).await?;
            Ok::<_, Failure>(())
        };
        if let Err(failure) = saved.await {
            let id = infraction.id;
            warning!("Couldn't remember where infraction {id} was logged: {failure}.");
        }
    }

    /// Does what the server set to happen after a punishment, once that of the member's earlier
    /// ones is done.
    pub(super) fn run_actions(
        self: &Arc<Self>,
        settings: &Arc<GuildSettings>,
        infraction: &Infraction,
        target: &Person,
        executor: &Person,
    ) {
        let actions = &settings.data.infractions.actions;
        let own = |actions: &[Action]| actions.to_vec();
        let messages = |actions: &[MessageAction]| {
            let actions = actions.iter().cloned();
            let as_any = |MessageAction::CreateMessage(message)| Action::CreateMessage(message);
            actions.map(as_any).collect()
        };
        let actions: Vec<Action> = match infraction.action {
            InfractionAction::Warn => own(&actions.Warn),
            InfractionAction::Mute => own(&actions.Mute),
            InfractionAction::Unmute => own(&actions.Unmute),
            InfractionAction::Kick => messages(&actions.Kick),
            InfractionAction::Ban => messages(&actions.Ban),
            InfractionAction::Unban => messages(&actions.Unban),
        };
        if actions.is_empty() {
            return;
        }

        let mut variables = self.describe("executor", settings.id, executor);
        variables.extend(self.describe("target", settings.id, target));
        variables.extend(infraction_variables(infraction));
        let line = (settings.id, infraction.target_id);
        let mut turn = self.following.actions.join(line);
        let (app, settings) = (Arc::clone(self), Arc::clone(settings));
        let infraction = infraction.clone();
        self.tasks.spawn(async move {
            turn.come().await;
            for (index, action) in actions.iter().enumerate() {
                let done = app.run_action(&settings, &infraction, action, index, &variables);
                if let Err(failure) = done.await {
                    let place = Place {
                        command: Some(name(action)),
                        ..Place::member(settings.id, infraction.target_id)
                    };
                    let operation = "Could not execute an additional infraction action.";
                    app.report(&failure, operation, place);
                }
            }
        });
    }

    async fn run_action(
        self: &Arc<Self>,
        settings: &GuildSettings,
        infraction: &Infraction,
        action: &Action,
        index: usize,
        variables: &Object,
    ) -> Result<(), Failure> {
        let (change, roles) = match action {
            Action::AddRoles(change) => (RoleChange::Add, &change.roles),
            Action::RemoveRoles(change) => (RoleChange::Remove, &change.roles),
            Action::SetRoles(change) => (RoleChange::Set, &change.roles),
            Action::CreateMessage(message) => {
                let place = format!("{}:{index}", infraction.action.name());
                let body = match settings.render_infraction(&place, variables.clone())? {
                    Some(Rendered::Ready { body, .. }) => body,
                    Some(Rendered::Invalid(_)) => {
                        let place = Place::member(settings.id, infraction.target_id);
                        let operation = "Render an additional infraction action message.";
                        self.report_message(settings.id, place, operation);
                        return Ok(());
                    }
                    Some(Rendered::Skipped(_)) | None => return Ok(()),
                };
                self.post_action_message(settings.id, &message.delivery, body, variables)
                    .await?;
                return Ok(());
            }
        };

        let id = infraction.target_id;
        let member = self.discord.fresh_member(settings.id, id).await?;
        if let Some(member) = member {
            let reason = format!("Custom action for infraction {}", infraction.id);
            self.change_roles(settings.id, &member, change, roles, &reason)
                .await?;
        }
        Ok(())
    }
}

fn name(action: &Action) -> &'static str {
    match action {
        Action::AddRoles(_) => "AddRoles",
        Action::RemoveRoles(_) => "RemoveRoles",
        Action::SetRoles(_) => "SetRoles",
        Action::CreateMessage(_) => "CreateMessage",
    }
}

fn link(guild_id: GuildId, message: &WebhookMessage) -> String {
    let (channel_id, id) = (message.channel_id, message.id);
    format!("https://discord.com/channels/{guild_id}/{channel_id}/{id}")
}
