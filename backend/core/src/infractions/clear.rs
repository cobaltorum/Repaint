//! Clearing a member's infractions, once whoever asked confirms it.

use std::{cmp::Reverse, sync::Arc};

use repaint_config::infractions::ManagementNotification;
use repaint_database::tables::InfractionAction;
use repaint_responses::{Object, Rendered, RenderedText};
use repaint_text::{format_duration, length};

use super::{Infraction, MAX_AUDIT_REASON_LENGTH, Order, Person, Undone};
use crate::{
    app::App,
    audit_log::{Action, Actor, Event},
    cache::member::Member,
    discord::File,
    error_log::Problem,
    handling::{Asker, Failure, Interaction, Place, Prompts, Reply, confirm_row},
    ids::UserId,
    logging::Category,
    settings::GuildSettings,
    variables::{member_variables, object, utc_date},
};

/// The most infractions that can be asked for.
pub const MAX_COUNT: i64 = 1_000;

/// How the buttons' IDs start. The answer, the question and the member follow.
pub const BUTTONS: &str = "ci:";

/// What's asked to be cleared.
#[derive(Clone, Debug)]
pub struct ClearRequest {
    pub target: Person,
    /// None for all of them.
    pub count: Option<i64>,
    pub order: Order,
    /// Whether to end the latest mute or ban among them.
    pub undoes: bool,
    pub reason: Option<String>,
    pub executor: Arc<Member>,
}

/// A clear that waits to be confirmed.
pub struct PendingClear {
    request: ClearRequest,
    settings: Arc<GuildSettings>,
    /// How many the question said.
    asked: i64,
}

impl App {
    /// Asks whether to really clear a member's infractions.
    pub async fn ask_to_clear(
        self: &Arc<Self>,
        asker: Asker<'_>,
        settings: &Arc<GuildSettings>,
        request: ClearRequest,
    ) -> Result<Reply, Failure> {
        let executor = &request.executor;
        let mut variables = member_variables("executor", &self.cache, settings.id, executor);
        let reason = request.reason.as_deref().unwrap_or_default();
        if length(reason) > MAX_AUDIT_REASON_LENGTH {
            return settings.reply("clear_infractions.reason_too_long", variables);
        }
        let target_id = request.target.id();
        let total = self.count_infractions(settings.id, target_id).await?;
        if total == 0 {
            variables.extend(self.describe("target", settings.id, &request.target));
            return settings.reply("clear_infractions.none_found", variables);
        }

        let asked = request.count.map_or(total, |count| count.min(total));
        let variables = self.clear_variables(settings, &request, asked);
        let reply = settings.reply("clear_infractions.confirm", variables)?;
        let Some(Rendered::Ready { body, .. }) = reply.message else {
            return Ok(reply);
        };
        let id = asker.id();
        let button = |answer: &str| format!("{BUTTONS}{answer}:{id}:{target_id}");
        let row = confirm_row("Confirm", &button("confirm"), &button("cancel"));
        let body = repaint_responses::with_control_rows(body, vec![row]);
        let pending = PendingClear {
            request,
            settings: Arc::clone(settings),
            asked,
        };
        let prompts: fn(&App) -> &Prompts<PendingClear> = |app| &app.clears;
        self.ask(asker, prompts, pending, body, |app, pending| {
            let PendingClear {
                request,
                settings,
                asked,
            } = pending;
            let variables = app.clear_variables(settings, request, *asked);
            match settings.render("clear_infractions.expired", variables) {
                Ok(Rendered::Ready { body, .. }) => Some(body),
                _ => None,
            }
        })
        .await?;
        Ok(Reply::none())
    }

    /// Clears a member's infractions or leaves them, as a button says.
    pub async fn answer_clear(
        self: &Arc<Self>,
        interaction: &Interaction,
        settings: &Arc<GuildSettings>,
    ) -> Result<Reply, Failure> {
        let unreadable = || Failure::Other("the button can't be read".to_owned());
        let parts: Vec<_> = interaction.custom_id.split(':').collect();
        let [_, answer, id, target_id] = *parts else {
            return Err(unreadable());
        };
        let id: u64 = id.parse().map_err(|_| unreadable())?;
        let target_id: UserId = target_id.parse().map_err(|_| unreadable())?;
        let member = &interaction.member;

        let is_theirs = |pending: &PendingClear| pending.request.executor.id() == member.id();
        if self
            .clears
            .get(id)
            .is_some_and(|pending| !is_theirs(&pending))
        {
            let variables = member_variables("executor", &self.cache, settings.id, member);
            return settings.reply("clear_infractions.not_allowed", variables);
        }
        // Taken before anything else, so pressing twice can't clear twice.
        let pending = self.clears.take(id);
        self.discord.defer_update(interaction).await?;
        let Some(pending) = pending else {
            // After a restart, only the buttons still know about it.
            let user = self.discord.user(target_id).await?;
            let missing = || Failure::Other(format!("Discord knows no user {target_id}"));
            let request = ClearRequest {
                target: Person::User(user.ok_or_else(missing)?),
                count: None,
                order: Order::Latest,
                undoes: false,
                reason: None,
                executor: Arc::clone(member),
            };
            let variables = self.clear_variables(settings, &request, 0);
            let reply = settings.reply("clear_infractions.expired", variables)?;
            return Ok(reply.with_rows(Vec::new()));
        };

        let request = ClearRequest {
            executor: Arc::clone(member),
            ..pending.request.clone()
        };
        let reply = if answer == "cancel" {
            let variables = self.clear_variables(settings, &request, pending.asked);
            settings.reply("clear_infractions.cancelled", variables)?
        } else {
            self.clear(settings, request).await?
        };
        Ok(reply.with_rows(Vec::new()))
    }

    async fn clear(
        self: &Arc<Self>,
        settings: &Arc<GuildSettings>,
        request: ClearRequest,
    ) -> Result<Reply, Failure> {
        let (guild_id, target_id) = (settings.id, request.target.id());
        let executor = &request.executor;
        // Read again now, so it covers what the member has at this moment.
        let mut found = self
            .infractions_of(guild_id, target_id, request.order, request.count)
            .await?;
        sort_newest_first(&mut found);
        let was_undone = request.undoes
            && self
                .undo_latest(settings, &found, executor, request.reason.as_deref())
                .await;
        let ids: Vec<_> = found.iter().map(|infraction| infraction.id).collect();
        let mut cleared = self.delete_infractions(guild_id, &ids).await?;
        sort_newest_first(&mut cleared);
        if !cleared.is_empty() {
            let note = was_undone.then(|| "The latest punishment was lifted".to_owned());
            self.audit.record(Event {
                target_id: Some(target_id),
                reason: request.reason.clone(),
                count: i32::try_from(cleared.len()).ok(),
                note,
                ..Event::new(
                    guild_id,
                    Action::InfractionsCleared,
                    Actor::moderator(executor.id()),
                )
            });
        }

        let executors = self.people(
            guild_id,
            cleared.iter().map(|infraction| infraction.executor_id),
        );
        let executors = executors.await?;
        let entries: Vec<_> = cleared
            .iter()
            .map(|infraction| self.cleared_entry(infraction, &executors[&infraction.executor_id]))
            .collect();
        let count = i64::try_from(cleared.len()).unwrap_or(i64::MAX);
        let mut variables = self.clear_variables(settings, &request, count);
        variables.extend(object!({
            "clear_punishment_undone": was_undone,
            "cleared_infractions": entries,
        }));
        if count > 0 {
            let (app, own) = (Arc::clone(self), Arc::clone(settings));
            let variables = variables.clone();
            self.follow_up(guild_id, target_id, async move {
                let change = ManagementNotification::Deletion;
                let key = "clear_infractions.user_notify";
                app.notify_changed(&own, target_id, change, key, variables.clone())
                    .await;
                let file = app.cleared_file(&own, target_id, variables.clone());
                let key = "logging.clear_infractions";
                app.send_log(&own, Category::Infractions, key, variables, &file)
                    .await;
            });
        }
        settings.reply("clear_infractions.done", variables)
    }

    /// Ends the latest mute or ban among infractions, and gets whether it did.
    async fn undo_latest(
        &self,
        settings: &GuildSettings,
        newest_first: &[Infraction],
        executor: &Member,
        reason: Option<&str>,
    ) -> bool {
        let mut infractions = newest_first.iter();
        let latest = infractions.find(|infraction| {
            matches!(
                infraction.action,
                InfractionAction::Mute | InfractionAction::Ban
            )
        });
        let Some(latest) = latest else {
            return false;
        };
        match self
            .undo_punishment(settings, latest, executor, reason)
            .await
        {
            Ok(undone) => undone == Undone::Lifted,
            Err(failure) => {
                let operation = "Could not undo a punishment while clearing infractions.";
                let place = Place::member(settings.id, latest.target_id);
                self.report(&failure, operation, place);
                false
            }
        }
    }

    fn clear_variables(
        &self,
        settings: &GuildSettings,
        request: &ClearRequest,
        count: i64,
    ) -> Object {
        let executor = &request.executor;
        let mut variables = member_variables("executor", &self.cache, settings.id, executor);
        variables.extend(self.describe("target", settings.id, &request.target));
        variables.extend(object!({
            "clear_reason": request.reason,
            "clear_count": count,
            "clear_requested_count": request.count,
            "clear_order": match request.order {
                Order::Latest => "latest",
                Order::Oldest => "oldest",
            },
            "clear_undoes_punishment": request.undoes,
            "clear_punishment_undone": false,
        }));
        variables
    }

    /// Describes a cleared infraction, also for a text file, where Discord's times don't show.
    fn cleared_entry(&self, infraction: &Infraction, executor: &Person) -> Object {
        let mut entry = self.list_entry(infraction, executor);
        for unused in [
            "title",
            "value",
            "log_url",
            "log_urls",
            "reason_truncated",
            "expires_in",
        ] {
            entry.shift_remove(unused);
        }
        let duration = entry.get("duration_ms").and_then(|length| length.as_f64());
        entry.extend(object!({
            "created_date": utc_date(infraction.created_at),
            "expires_date": infraction.expires_at.map(utc_date),
            "duration": duration.map(format_duration),
        }));
        entry
    }

    fn cleared_file(
        &self,
        settings: &GuildSettings,
        target_id: UserId,
        variables: Object,
    ) -> Vec<File> {
        const KEY: &str = "logging.clear_infractions_file";
        const OPERATION: &str = "Render the file of a server log.";
        let place = Place {
            response_key: Some(KEY),
            ..Place::server(settings.id)
        };
        let text = match settings.render_text(KEY, variables) {
            Ok(RenderedText::Ready(text)) => text,
            Ok(RenderedText::Skipped(_)) => return Vec::new(),
            Ok(RenderedText::Invalid(_)) => {
                self.report(
                    &Failure::Setting(Problem::InvalidResponse),
                    OPERATION,
                    place,
                );
                return Vec::new();
            }
            Err(error) => {
                self.report(&error.into(), OPERATION, place);
                return Vec::new();
            }
        };
        vec![File {
            name: format!("cleared-infractions-{target_id}.txt"),
            data: text.into_bytes(),
            content_type: Some("text/plain; charset=utf-8".to_owned()),
        }]
    }
}

fn sort_newest_first(infractions: &mut [Infraction]) {
    infractions
        .sort_by_key(|infraction| Reverse((infraction.created_at.as_millisecond(), infraction.id)));
}
