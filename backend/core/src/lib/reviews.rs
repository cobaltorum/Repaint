//! What reports and ban requests share: their messages in the review channel, the reminders about
//! them, and clearing all of them at once.

use std::{collections::BTreeSet, sync::Arc};

use jiff::{SignedDuration, Timestamp};
use repaint_database::tables::ReviewReminderKind;
use repaint_responses::{Object, Rendered, uses_components_v2, with_control_rows};
use serde_json::{Value, json};

use crate::{
    app::App,
    lib::{
        ban_requests,
        cache::Member,
        discord::{DiscordError, Webhook},
        error_log::{Problem, Report},
        handling::{Asker, Failure, Interaction, Place, Prompts, Reply, confirm_row},
        reports,
        settings::GuildSettings,
        utils::MessageId,
        variables::{member_variables, object, seconds},
    },
};

/// The most roles Discord lets a message name as mentioned.
const MAX_MENTIONED_ROLES: usize = 100;

/// What moderators review.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Reviewed {
    Reports,
    BanRequests,
}

impl Reviewed {
    /// What buttons and messages call it.
    fn key(self) -> &'static str {
        match self {
            Self::Reports => "reports",
            Self::BanRequests => "ban_requests",
        }
    }

    fn reminder(self) -> ReviewReminderKind {
        match self {
            Self::Reports => ReviewReminderKind::MessageReports,
            Self::BanRequests => ReviewReminderKind::BanRequests,
        }
    }
}

fn is_mass_mention(role: &str) -> bool {
    matches!(role, "here" | "everyone")
}

/// Writes who a review pings, or none for nobody.
pub fn notify_mentions(roles: &[String]) -> Option<String> {
    let mentions: Vec<_> = roles
        .iter()
        .map(|role| {
            if is_mass_mention(role) {
                format!("@{role}")
            } else {
                format!("<@&{role}>")
            }
        })
        .collect();

    (!mentions.is_empty()).then(|| mentions.join(" "))
}

/// Lets a new review ping the roles it's for, and nobody else.
pub fn with_mentions(mut body: Object, roles: &[String]) -> Object {
    // This lets both through wherever they are, so what people wrote has them broken.
    let parsed: &[&str] = if roles.iter().any(|role| is_mass_mention(role)) {
        &["everyone"]
    } else {
        &[]
    };
    let named: BTreeSet<_> = roles
        .iter()
        .filter(|role| !is_mass_mention(role))
        .take(MAX_MENTIONED_ROLES)
        .collect();
    let allowed = json!({ "parse": parsed, "roles": named });
    body.insert("allowed_mentions".to_owned(), allowed);

    body
}

/// Prepares a message to take another's place.
fn as_edit(mut body: Object) -> Object {
    if uses_components_v2(&body) {
        body.insert("content".to_owned(), Value::Null);
        body.insert("embeds".to_owned(), json!([]));
    }
    body.insert("allowed_mentions".to_owned(), json!({ "parse": [] }));
    body
}

impl App {
    /// Changes a review's message.
    ///
    /// # Arguments
    ///
    /// * `operation` - What Repaint is doing, for the server's error log.
    ///
    /// # Returns
    ///
    /// Whether the server's version of the message could be used.
    pub async fn edit_review(
        &self,
        settings: &GuildSettings,
        webhook: &Webhook,
        id: MessageId,
        key: &str,
        variables: Object,
        operation: &str,
    ) -> Result<bool, Failure> {
        let body = match settings.render(key, variables.clone())? {
            Rendered::Ready { body, .. } => body,
            Rendered::Invalid(_) => return Ok(false),
            Rendered::Skipped(_) => return Ok(true),
        };
        let is_v2 = uses_components_v2(&body);
        let edit = async |body| {
            let body = as_edit(body);
            let edited = self.discord.edit_webhook_message(webhook, id, &body, &[]);
            edited.await
        };
        let error = match edit(body).await {
            Ok(_) => return Ok(true),
            Err(error) => error,
        };

        // A message with Components V2 can't lose them, so the server's own version, which has
        // none, gives way to the default.
        let is_layout_refused = matches!(
            error,
            DiscordError::Refused {
                is_layout_refused: true,
                ..
            }
        );
        if is_v2 || !is_layout_refused {
            return Err(error.into());
        }

        match settings.render_default(key, variables)? {
            Rendered::Ready { body, .. } if uses_components_v2(&body) => edit(body).await?,
            _ => return Err(error.into()),
        };

        self.errors.record(Report {
            response_key: Some(key),
            ..Report::new(settings.id, Problem::ReviewResponseFormat, operation)
        });

        Ok(true)
    }
}

// Reminders that something has waited too long for a review.

/// Reminds every server whose oldest report or ban request has waited too long.
pub async fn remind_all(app: &Arc<App>) -> Result<(), Failure> {
    for (what, operation) in [
        (Reviewed::Reports, "Send a message report reminder."),
        (Reviewed::BanRequests, "Send a ban request reminder."),
    ] {
        let mut connection = app.database.get().await?;
        let waiting = queries::waiting(&mut connection, what).await?;
        drop(connection);
        for waiting in waiting {
            if let Err(failure) = remind(app, what, waiting).await {
                app.report(&failure, operation, Place::server(waiting.guild_id));
            }
        }
    }

    Ok(())
}

async fn remind(app: &App, what: Reviewed, waiting: queries::Waiting) -> Result<(), Failure> {
    let guild_id = waiting.guild_id;
    let settings = app.settings.guild(guild_id).await?;
    let (is_on, reminder, webhook, prefix) = match what {
        Reviewed::Reports => {
            let own = &settings.data.message_reports;
            (own.enabled, &own.reminder, &own.webhook, "message_report")
        }
        Reviewed::BanRequests => {
            let own = &settings.data.ban_requests;
            (own.enabled, &own.reminder, &own.webhook, "ban_request")
        }
    };
    let (Some(saved), Some(oldest_at)) = (webhook, waiting.oldest_at) else {
        return Ok(());
    };

    let now = Timestamp::now();
    let ago = |milliseconds| now - SignedDuration::from_millis(milliseconds);
    if !is_on || !reminder.enabled || oldest_at > ago(reminder.after_ms) {
        return Ok(());
    }
    let Some(webhook) = Webhook::parse(&saved.url) else {
        let operation = "Post a review reminder.";
        let report = Report::new(guild_id, Problem::InvalidWebhook, operation);
        app.errors.record(report);
        return Ok(());
    };

    let mut connection = app.database.get().await?;
    let last = ago(reminder.repeat_ms);
    if !queries::claim_reminder(&mut connection, guild_id, what, now, last).await? {
        return Ok(());
    }
    let Some(oldest) = queries::oldest(&mut connection, guild_id, what).await? else {
        return Ok(());
    };
    drop(connection);

    let channel_id = oldest.review_channel_id.map(|id| id.0.to_string());
    let channel_id = channel_id.as_ref().unwrap_or(&saved.channel_id);
    let url = oldest.review_message_id.map(|id| {
        let id = id.0;
        format!("https://discord.com/channels/{guild_id}/{channel_id}/{id}")
    });
    let own = object!({
        "pending_count": waiting.count,
        "oldest_id": oldest.id,
        "oldest_timestamp": seconds(oldest_at),
        "oldest_url": url,
        "oldest_target_id": oldest.target_id,
        "reminder_role_mentions": notify_mentions(&reminder.mention_roles),
    });

    let own = own.into_iter();
    let variables = own.map(|(name, value)| (format!("{prefix}_{name}"), value));
    let key = format!("{prefix}.reminder");
    match settings.render(&key, variables.collect())? {
        Rendered::Ready { body, .. } => {
            let body = with_mentions(body, &reminder.mention_roles);
            app.discord.post(&webhook, &body, &[]).await?;
        }
        Rendered::Invalid(_) => {
            let place = Place {
                response_key: Some(&key),
                ..Place::server(guild_id)
            };
            app.report_message(guild_id, place, "Render a review reminder.");
        }
        Rendered::Skipped(_) => {}
    }

    Ok(())
}

// Disregarding every open report or ban request, once whoever asked confirms it.

/// How the buttons' IDs start. What's cleared, the answer and the question follow.
pub const CLEAR_OPEN_BUTTONS: &str = "clear-open:";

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
        let button = |answer: &str| format!("{CLEAR_OPEN_BUTTONS}{key}:{answer}:{id}");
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
        let what = what
            .into_iter()
            .find(|what| what.key() == key)
            .ok_or_else(unreadable)?;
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

mod queries {
    use diesel::{
        BoolExpressionMethods, ExpressionMethods, OptionalExtension, QueryDsl, QueryResult,
        Queryable,
        dsl::{count_star, min},
    };
    use diesel_async::{AsyncPgConnection, RunQueryDsl};
    use jiff::Timestamp;
    use repaint_database::tables::{
        BanRequestStatus, MessageReportStatus, ban_request, message_report, review_reminder,
    };
    use twilight_model::id::marker::{ChannelMarker, GuildMarker, MessageMarker, UserMarker};

    use super::Reviewed;
    use crate::lib::utils::{GuildId, SavedId, UserId};

    /// What waits for a review in a server.
    #[derive(Clone, Copy, Debug, Queryable)]
    pub struct Waiting {
        #[diesel(deserialize_as = SavedId<GuildMarker>)]
        pub guild_id: GuildId,
        pub count: i64,
        pub oldest_at: Option<Timestamp>,
    }

    /// What waited the longest.
    #[derive(Debug, Queryable)]
    pub struct Oldest {
        pub id: i32,
        #[diesel(deserialize_as = SavedId<UserMarker>)]
        pub target_id: UserId,
        pub review_message_id: Option<SavedId<MessageMarker>>,
        /// None for ban requests, which don't save it.
        pub review_channel_id: Option<SavedId<ChannelMarker>>,
    }

    pub async fn waiting(
        connection: &mut AsyncPgConnection,
        what: Reviewed,
    ) -> QueryResult<Vec<Waiting>> {
        match what {
            Reviewed::Reports => {
                let pending = message_report::status.eq(MessageReportStatus::Pending);
                message_report::table
                    .filter(pending)
                    .group_by(message_report::guild_id)
                    .select((
                        message_report::guild_id,
                        count_star(),
                        min(message_report::reported_at),
                    ))
                    .load(connection)
                    .await
            }
            Reviewed::BanRequests => {
                let pending = ban_request::status.eq(BanRequestStatus::Pending);
                ban_request::table
                    .filter(pending)
                    .group_by(ban_request::guild_id)
                    .select((
                        ban_request::guild_id,
                        count_star(),
                        min(ban_request::requested_at),
                    ))
                    .load(connection)
                    .await
            }
        }
    }

    /// Notes that a reminder is sent now, unless the last one was after `last`.
    pub async fn claim_reminder(
        connection: &mut AsyncPgConnection,
        guild_id: GuildId,
        what: Reviewed,
        now: Timestamp,
        last: Timestamp,
    ) -> QueryResult<bool> {
        let row = (
            review_reminder::guild_id.eq(guild_id.to_string()),
            review_reminder::kind.eq(what.reminder()),
            review_reminder::sent_at.eq(now),
        );
        let claim = diesel::insert_into(review_reminder::table)
            .values(row)
            .on_conflict((review_reminder::guild_id, review_reminder::kind))
            .do_update()
            .set(review_reminder::sent_at.eq(now));
        let claimed =
            diesel::query_dsl::methods::FilterDsl::filter(claim, review_reminder::sent_at.le(last));

        Ok(claimed.execute(connection).await? > 0)
    }

    pub async fn oldest(
        connection: &mut AsyncPgConnection,
        guild_id: GuildId,
        what: Reviewed,
    ) -> QueryResult<Option<Oldest>> {
        let guild_id = guild_id.to_string();
        match what {
            Reviewed::Reports => message_report::table
                .filter(message_report::guild_id.eq(guild_id))
                .filter(message_report::status.eq(MessageReportStatus::Pending))
                .order(message_report::reported_at)
                .select((
                    message_report::id,
                    message_report::author_id,
                    message_report::review_message_id,
                    message_report::review_channel_id,
                ))
                .first(connection)
                .await
                .optional(),
            Reviewed::BanRequests => {
                let found: Option<(i32, SavedId<UserMarker>, Option<SavedId<MessageMarker>>)> =
                    ban_request::table
                        .filter(ban_request::guild_id.eq(guild_id))
                        .filter(ban_request::status.eq(BanRequestStatus::Pending))
                        .order(ban_request::requested_at)
                        .select((
                            ban_request::id,
                            ban_request::target_id,
                            ban_request::review_message_id,
                        ))
                        .first(connection)
                        .await
                        .optional()?;

                Ok(found.map(|(id, target_id, review_message_id)| Oldest {
                    id,
                    target_id: target_id.0,
                    review_message_id,
                    review_channel_id: None,
                }))
            }
        }
    }

    /// Gets the IDs of everything that waits in a server, oldest first.
    pub async fn open(
        connection: &mut AsyncPgConnection,
        guild_id: GuildId,
        what: Reviewed,
    ) -> QueryResult<Vec<i32>> {
        let guild_id = guild_id.to_string();
        match what {
            Reviewed::Reports => {
                message_report::table
                    .filter(message_report::guild_id.eq(guild_id))
                    .filter(message_report::status.eq(MessageReportStatus::Pending))
                    .order(message_report::id)
                    .select(message_report::id)
                    .load(connection)
                    .await
            }
            Reviewed::BanRequests => {
                ban_request::table
                    .filter(ban_request::guild_id.eq(guild_id))
                    .filter(ban_request::status.eq(BanRequestStatus::Pending))
                    .order(ban_request::id)
                    .select(ban_request::id)
                    .load(connection)
                    .await
            }
        }
    }

    /// Counts how many of `ids` someone disregarded.
    pub async fn count_disregarded(
        connection: &mut AsyncPgConnection,
        guild_id: GuildId,
        what: Reviewed,
        ids: &[i32],
        reviewer_id: UserId,
    ) -> QueryResult<i64> {
        let guild_id = guild_id.to_string();
        let reviewer_id = reviewer_id.to_string();
        match what {
            Reviewed::Reports => {
                let own = message_report::guild_id
                    .eq(guild_id)
                    .and(message_report::id.eq_any(ids))
                    .and(message_report::status.eq(MessageReportStatus::Disregarded))
                    .and(message_report::resolved_by.eq(reviewer_id));
                message_report::table
                    .filter(own)
                    .count()
                    .get_result(connection)
                    .await
            }
            Reviewed::BanRequests => {
                let own = ban_request::guild_id
                    .eq(guild_id)
                    .and(ban_request::id.eq_any(ids))
                    .and(ban_request::status.eq(BanRequestStatus::Disregarded))
                    .and(ban_request::resolved_by.eq(reviewer_id));
                ban_request::table
                    .filter(own)
                    .count()
                    .get_result(connection)
                    .await
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pings_only_the_chosen_roles() {
        let roles = |roles: &[&str]| {
            roles
                .iter()
                .map(|role| (*role).to_owned())
                .collect::<Vec<_>>()
        };

        assert_eq!(notify_mentions(&[]), None);
        let both = roles(&["here", "1"]);
        assert_eq!(notify_mentions(&both).unwrap(), "@here <@&1>");

        let allowed =
            |list: &[String]| with_mentions(Object::new(), list)["allowed_mentions"].clone();
        assert_eq!(
            allowed(&both),
            json!({ "parse": ["everyone"], "roles": ["1"] })
        );
        let twice = roles(&["2", "2"]);
        assert_eq!(allowed(&twice), json!({ "parse": [], "roles": ["2"] }));
    }
}
