//! Goes on with commands that waited: for a time, or for an answer that never came.

use std::sync::Arc;

use futures_util::future::join_all;
use jiff::Timestamp;
use repaint_config::custom_commands::{Action, Plan, Presses};
use repaint_database::tables::{CustomCommandRunStatus as Status, CustomCommandSessionKind};

use super::{
    CustomCommand,
    prompt::{SavedPrompt, SavedSession},
    queries::{self, Session},
    run::{End, Entry, Run, Start},
};
use crate::{
    app::App,
    handling::{Failure, Place, Replier},
};

/// The most schedules that run at once.
const BATCH: i64 = 25;

impl Run<'_> {
    /// Describes what's needed to go on later.
    ///
    /// # Arguments
    ///
    /// * `path` - The prompt or schedule it goes on from.
    /// * `delay` - How long until it's due, in milliseconds.
    pub(super) fn session(&self, path: &str, delay: i64, prompt: Option<SavedPrompt>) -> Session {
        let start = &self.start;
        let saved = SavedSession {
            variables: self.values.clone(),
            root: start.entry.root(),
            prompt,
            loops: start.loops.clone(),
        };
        let due = Timestamp::now().as_millisecond().saturating_add(delay);
        Session {
            id: new_id(),
            guild_id: start.settings.id,
            command: start.command.name().to_owned(),
            hash: start.command.hash.clone(),
            step_path: path.to_owned(),
            values: saved.write(),
            executor_id: start.executor.id(),
            channel_id: start.channel.id,
            message_id: None,
            allowed_user_id: None,
            pressed_by: None,
            due_at: Timestamp::from_millisecond(due).unwrap_or(Timestamp::MAX),
        }
    }

    pub(super) async fn save_session(
        &self,
        kind: CustomCommandSessionKind,
        session: Session,
    ) -> Result<(), End> {
        let mut connection = self.start.app.database.get().await?;
        Ok(queries::save_session(&mut connection, kind, &session).await?)
    }
}

pub(super) fn new_id() -> String {
    uuid::Uuid::new_v4().simple().to_string()
}

/// Runs the schedules that are due, and ends the prompts nobody can answer anymore.
pub async fn continue_sessions(app: &Arc<App>) -> Result<(), Failure> {
    let (schedules, prompts) = tokio::join!(run_schedules(app), end_prompts(app));
    schedules.and(prompts)
}

async fn run_schedules(app: &Arc<App>) -> Result<(), Failure> {
    let mut connection = app.database.get().await?;
    let due = queries::take_due(&mut connection, BATCH).await?;
    drop(connection);
    for session in due {
        let operation = "Run scheduled custom command steps.";
        let entry = |_: &CustomCommand| Some(Entry::Scheduled(session.step_path.clone()));
        go_on(app, &session, operation, entry).await;
    }
    Ok(())
}

async fn end_prompts(app: &Arc<App>) -> Result<(), Failure> {
    let mut connection = app.database.get().await?;
    let expired = queries::take_expired(&mut connection).await?;
    drop(connection);
    join_all(expired.iter().map(|session| session.take_buttons_away(app))).await;
    for session in &expired {
        let operation = "Run a custom command's steps for an expired prompt.";
        go_on(app, session, operation, |command| {
            let Plan { step, .. } = command.step(&session.step_path)?;
            let Action::Prompt(prompt) = &step.action else {
                return None;
            };
            let is_many = prompt.presses == Presses::Many;
            let has_steps = is_many || !prompt.expired.is_empty();
            has_steps.then(|| Entry::Expired {
                prompt: session.step_path.clone(),
                root: is_many.then(|| SavedSession::read(&session.values).root),
            })
        })
        .await;
    }
    Ok(())
}

/// Goes on with a command in the channel it was used in.
async fn go_on(
    app: &Arc<App>,
    session: &Session,
    operation: &str,
    entry: impl FnOnce(&CustomCommand) -> Option<Entry>,
) {
    let result = async {
        let settings = app.settings.guild(session.guild_id).await?;
        let command = settings.custom_command(&session.command);
        let Some(command) = command.filter(|command| command.hash == session.hash) else {
            return Ok(());
        };
        let Some(entry) = entry(command) else {
            return Ok(());
        };
        let executor = app.discord.member(settings.id, session.executor_id).await?;
        let channel = app.discord.channel(settings.id, session.channel_id).await?;
        let (Some(executor), Some(channel)) = (executor, channel) else {
            return Ok(());
        };
        let may_use = app.may_use(&settings, &executor, command).await?;
        let saved = SavedSession::read(&session.values);
        let start = Start {
            app,
            settings: &settings,
            command,
            executor,
            replier: &Replier::to_channel(app, &settings, command.name(), channel.id),
            channel,
            values: saved.variables,
            loops: saved.loops,
            entry,
        };
        if may_use {
            start.run().await;
        } else {
            let why = "The member lost access before the steps ran.";
            start.record(Status::Denied, Some(why), Some(&session.step_path), 0, 0);
        }
        Ok::<_, Failure>(())
    };
    if let Err(failure) = result.await {
        let place = Place {
            command: Some(&session.command),
            ..Place::server(session.guild_id)
        };
        app.report(&failure, operation, place);
    }
}
