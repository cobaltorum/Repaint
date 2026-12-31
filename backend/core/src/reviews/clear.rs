//! Disregarding every open report or ban request, once whoever asked confirms it.

use std::sync::Arc;

use repaint_responses::{Object, Rendered, with_control_rows};

use super::{Reviewed, queries};
use crate::{
    app::App,
    ban_requests,
    cache::member::Member,
    handling::{Asker, Failure, Interaction, Prompts, Reply, confirm_row},
    reports,
    settings::GuildSettings,
    variables::member_variables,
};

/// How the buttons' IDs start. What's cleared, the answer and the question follow.
pub const CLEAR_BUTTONS: &str = "clear-open:";

/// A clear that waits to be confirmed.
pub struct PendingClear {
    what: Reviewed,
    executor: Arc<Member>,
    settings: Arc<GuildSettings>,
    /// How many the question said.
    count: usize,
}

impl App {
    /// Asks whether to really clear everything that's open.
    pub async fn ask_to_clear_open(
        self: &Arc<Self>,
        asker: Asker<'_>,
        settings: &Arc<GuildSettings>,
        executor: &Arc<Member>,
        what: Reviewed,
    ) -> Result<Reply, Failure> {
        let key = what.key();
        let count = self.open_reviews(settings, what).await?.len();
        if count == 0 {
            let variables = member_variables("executor", &self.cache, settings.id, executor);
            return settings.reply(&format!("clear_{key}.none"), variables);
        }
        let variables = self.clear_open_variables(settings, executor, count);
        let reply = settings.reply(&format!("clear_{key}.confirm"), variables)?;
        let Some(Rendered::Ready { body, .. }) = reply.message else {
            return Ok(reply);
        };
        let id = asker.id();
        let button = |answer: &str| format!("{CLEAR_BUTTONS}{key}:{answer}:{id}");
        let row = confirm_row("Confirm", &button("confirm"), &button("cancel"));
        let pending = PendingClear {
            what,
            executor: Arc::clone(executor),
            settings: Arc::clone(settings),
            count,
        };
        let prompts: fn(&App) -> &Prompts<PendingClear> = |app| &app.open_clears;
        let body = with_control_rows(body, vec![row]);
        self.ask(asker, prompts, pending, body, |app, pending| {
            let settings = &pending.settings;
            let variables = app.clear_open_variables(settings, &pending.executor, pending.count);
            let key = format!("clear_{}.expired", pending.what.key());
            match settings.render(&key, variables) {
                Ok(Rendered::Ready { body, .. }) => Some(body),
                _ => None,
            }
        })
        .await?;
        Ok(Reply::none())
    }

    /// Clears everything that's open or leaves it, as a button says.
    pub async fn answer_clear_open(
        self: &Arc<Self>,
        interaction: &Interaction,
        settings: &Arc<GuildSettings>,
    ) -> Result<Reply, Failure> {
        let unreadable = || Failure::Other("the button can't be read".to_owned());
        let parts: Vec<_> = interaction.custom_id.split(':').collect();
        let [_, key, answer, id] = *parts else {
            return Err(unreadable());
        };
        let what = [Reviewed::Reports, Reviewed::BanRequests];
        let what = what.into_iter().find(|what| what.key() == key);
        let what = what.ok_or_else(unreadable)?;
        let id: u64 = id.parse().map_err(|_| unreadable())?;
        let member = &interaction.member;

        let pending = self.open_clears.get(id);
        if pending.is_some_and(|pending| pending.executor.id() != member.id()) {
            let variables = member_variables("executor", &self.cache, settings.id, member);
            return settings.reply(&format!("clear_{key}.not_allowed"), variables);
        }
        // Taken before anything else, so pressing twice can't clear twice.
        let pending = self.open_clears.take(id);
        self.discord.defer_update(interaction).await?;
        let (ending, count) = match pending {
            // After a restart, only the buttons still know about it.
            None => ("expired", 0),
            Some(pending) if answer == "cancel" => ("cancelled", pending.count),
            Some(_) => ("done", self.clear_open(settings, member, what).await?),
        };
        let variables = self.clear_open_variables(settings, member, count);
        let reply = settings.reply(&format!("clear_{key}.{ending}"), variables)?;
        Ok(reply.with_rows(Vec::new()))
    }

    async fn clear_open(
        self: &Arc<Self>,
        settings: &Arc<GuildSettings>,
        executor: &Arc<Member>,
        what: Reviewed,
    ) -> Result<usize, Failure> {
        // Read again now, so it covers what's open at this moment.
        let ids = self.open_reviews(settings, what).await?;
        for id in &ids {
            match what {
                Reviewed::Reports => {
                    let action = reports::Review::Disregard;
                    self.close_report(settings, *id, action, executor).await?;
                }
                Reviewed::BanRequests => {
                    let action = ban_requests::Review::Disregard;
                    self.close_ban_request(settings, *id, action, executor, None)
                        .await?;
                }
            }
        }
        let mut connection = self.database.get().await?;
        let id = executor.id();
        let count =
            queries::count_disregarded(&mut connection, settings.id, what, &ids, id).await?;
        Ok(usize::try_from(count).unwrap_or_default())
    }

    async fn open_reviews(
        &self,
        settings: &GuildSettings,
        what: Reviewed,
    ) -> Result<Vec<i32>, Failure> {
        let mut connection = self.database.get().await?;
        Ok(queries::open(&mut connection, settings.id, what).await?)
    }

    fn clear_open_variables(
        &self,
        settings: &GuildSettings,
        executor: &Member,
        count: usize,
    ) -> Object {
        let mut variables = member_variables("executor", &self.cache, settings.id, executor);
        variables.insert("clear_count".to_owned(), count.into());
        variables
    }
}
