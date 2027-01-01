//! What backs an infraction: links, text, and files.

use std::{collections::BTreeMap, sync::Arc};

use diesel::Queryable;
use jiff::Timestamp;
use repaint_database::tables::EvidenceKind;
use repaint_responses::{Object, Rendered};
use repaint_service::warning;
use repaint_text::{is_whitespace, length};
use reqwest::Url;
use serde_json::{Value, json};
use twilight_model::{
    guild::Permissions,
    id::marker::{GuildMarker, UserMarker},
};

use super::{
    Infraction,
    evidence_files::{EvidenceFiles, MediaUpload},
    infraction_variables, log_key, queries as infractions,
};
use crate::{
    app::App,
    lib::{
        cache::Member,
        discord::{ReceivedMessage, Webhook},
        handling::{Failure, Flag, Place, Reply},
        logging::{Category, message_url, names},
        messages::AuthorSearch,
        settings::GuildSettings,
        transcripts::NewTranscript,
        utils::{ChannelId, GuildId, MessageId, SavedId, UserId},
        variables::{member_variables, object, person_variables, seconds},
    },
};

/// The most items that can be added at once.
const MAX_ITEMS: usize = 25;
const MAX_LINK_LENGTH: usize = 2_048;
const MAX_TEXT_LENGTH: usize = 1_000;

/// The most items a message lists.
const LISTED: usize = 10;

pub const EVIDENCE_FLAG: Flag = Flag {
    accepts: Some(|_| true),
    ..Flag::value(&["evidence", "e"])
};

pub fn evidence_option() -> Value {
    json!({
        "name": "evidence",
        "type": 3,
        "description": "Links or text backing the infraction. Separate links with spaces.",
        "required": false,
        "max_length": 6_000,
    })
}

/// Something that backs an infraction.
#[derive(Clone, Debug, PartialEq, Queryable)]
pub struct Evidence {
    pub id: i32,
    #[diesel(deserialize_as = SavedId<GuildMarker>)]
    pub guild_id: GuildId,
    pub infraction_id: i32,
    #[diesel(deserialize_as = SavedId<UserMarker>)]
    pub author_id: UserId,
    pub kind: EvidenceKind,
    pub content: String,
    pub created_at: Timestamp,
    /// The files it stands for, on the message Repaint posted them with.
    pub attachment_ids: Option<Vec<String>>,
    pub message_id: Option<String>,
}

/// Evidence that isn't saved yet.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct NewEvidence {
    pub kind: EvidenceKind,
    pub content: String,
}

/// The evidence someone gave with a command.
#[derive(Default)]
pub struct GivenEvidence {
    pub items: Vec<NewEvidence>,
    pub media: Option<MediaUpload>,
}

/// What happened to an infraction's evidence.
enum Change {
    Added(Vec<Evidence>),
    Deleted(Vec<Evidence>),
}

/// Describes a list of evidence for messages.
///
/// # Arguments
///
/// * `name` - What the list is called in messages.
/// * `first` - The number of its first item.
pub fn evidence_variables(name: &str, evidence: &[Evidence], first: usize) -> Object {
    let items: Vec<_> = evidence
        .iter()
        .take(LISTED)
        .enumerate()
        .map(|(index, item)| {
            json!({
                "id": item.id,
                "position": first + index,
                "kind": item.kind.name(),
                "is_link": item.kind != EvidenceKind::Text,
                "content": item.content,
                "author_id": item.author_id,
                "author_mention": format!("<@{}>", item.author_id),
                "created_timestamp": seconds(item.created_at),
            })
        })
        .collect();

    Object::from_iter([
        (format!("{name}_count"), evidence.len().into()),
        (
            format!("{name}_more"),
            (evidence.len() - items.len()).into(),
        ),
        (name.to_owned(), items.into()),
    ])
}

/// Gets where an infraction was logged, for messages.
pub fn log_links(infraction: &Infraction) -> Value {
    let copies = infraction.log_copy_urls.iter().flatten();
    let urls = infraction.log_message_url.iter().chain(copies);
    urls.map(|url| json!({ "url": url, "channel_id": url.rsplit('/').nth(1) }))
        .collect()
}

/// Reads what was typed as evidence. Each link is an item, and so is the text between two.
fn split_evidence<'a>(words: impl IntoIterator<Item = &'a str>) -> Vec<NewEvidence> {
    let mut items: Vec<NewEvidence> = Vec::new();
    let mut is_text = false;
    for word in words.into_iter().map(repaint_text::trim) {
        if word.is_empty() {
            continue;
        }

        if let Some(link) = read_link(word) {
            items.push(NewEvidence {
                kind: EvidenceKind::Link,
                content: link.to_owned(),
            });
            is_text = false;
        } else if let Some(text) = items.last_mut().filter(|_| is_text) {
            text.content.push(' ');
            text.content.push_str(word);
        } else {
            items.push(NewEvidence {
                kind: EvidenceKind::Text,
                content: word.to_owned(),
            });
            is_text = true;
        }
    }

    items
}

/// Reads a link, which may be in angle brackets to keep Discord from previewing it.
fn read_link(word: &str) -> Option<&str> {
    let inner = word
        .strip_prefix('<')
        .and_then(|word| word.strip_suffix('>'));
    let url = inner.filter(|inner| !inner.is_empty()).unwrap_or(word);
    let (scheme, rest) = url.split_once("://")?;
    let is_web = scheme.eq_ignore_ascii_case("http") || scheme.eq_ignore_ascii_case("https");
    let is_link = is_web && !rest.is_empty() && !url.contains(is_whitespace);
    (is_link && Url::parse(url).is_ok()).then_some(url)
}

impl GuildSettings {
    /// Reads the evidence someone gives, or answers why it can't be used.
    pub fn read_evidence<'a>(
        &self,
        app: &App,
        executor: &Member,
        words: impl IntoIterator<Item = &'a str>,
        files: EvidenceFiles,
    ) -> Result<Result<GivenEvidence, Reply>, Failure> {
        let items = split_evidence(words);
        let mut variables = member_variables("executor", &app.cache, self.id, executor);
        let mut refuse = |key: &str, more: Object| {
            variables.extend(more);
            let reply = self.reply(key, std::mem::take(&mut variables))?;
            Ok(Err(reply))
        };

        let files = match files.select(!items.is_empty(), self) {
            Ok(files) => files,
            Err(key) => return refuse(key, Object::new()),
        };
        if items.len() > MAX_ITEMS {
            let more = object!({ "evidence_limit": MAX_ITEMS });
            return refuse("evidence.too_many", more);
        }

        let is_too_long = |item: &NewEvidence| {
            let limit = match item.kind {
                EvidenceKind::Link => MAX_LINK_LENGTH,
                _ => MAX_TEXT_LENGTH,
            };
            length(&item.content) > limit
        };
        if items.iter().any(is_too_long) {
            let more = object!({
                "evidence_link_limit": MAX_LINK_LENGTH,
                "evidence_text_limit": MAX_TEXT_LENGTH,
            });
            return refuse("evidence.item_too_long", more);
        }

        Ok(Ok(GivenEvidence {
            items,
            media: MediaUpload::new(files),
        }))
    }
}

impl App {
    /// Gets an infraction's evidence, oldest first.
    pub async fn evidence_of(
        &self,
        guild_id: GuildId,
        infraction_id: i32,
    ) -> Result<Vec<Evidence>, Failure> {
        let mut connection = self.database.get().await?;
        Ok(queries::list(&mut connection, guild_id, infraction_id).await?)
    }

    /// Saves evidence without telling anyone.
    pub async fn store_evidence(
        &self,
        infraction: &Infraction,
        author_id: UserId,
        items: &[NewEvidence],
    ) -> Result<Vec<Evidence>, Failure> {
        if items.is_empty() {
            return Ok(Vec::new());
        }
        let mut connection = self.database.get().await?;
        let guild_id = infraction.guild_id;
        let id = infraction.id;
        Ok(queries::store(&mut connection, guild_id, id, author_id, items).await?)
    }

    /// Adds evidence to an infraction that stands without it, so a failure is only reported.
    pub async fn try_store_evidence(
        &self,
        infraction: &Infraction,
        author_id: UserId,
        items: &[NewEvidence],
        operation: &str,
    ) -> Vec<Evidence> {
        match self.store_evidence(infraction, author_id, items).await {
            Ok(stored) => stored,
            Err(failure) => {
                let place = Place::member(infraction.guild_id, infraction.target_id);
                self.report(&failure, operation, place);
                Vec::new()
            }
        }
    }

    /// Adds evidence to an infraction, and shows it in the server's logs.
    ///
    /// # Arguments
    ///
    /// * `files` - Evidence that was saved with its files, which is only shown.
    pub async fn add_evidence(
        self: &Arc<Self>,
        settings: &Arc<GuildSettings>,
        infraction: &Infraction,
        executor: &Arc<Member>,
        items: &[NewEvidence],
        files: Vec<Evidence>,
    ) -> Result<Vec<Evidence>, Failure> {
        // The files were saved first, so they come first in the infraction's list too.
        let mut added = files;
        let stored = self.store_evidence(infraction, executor.id(), items);
        added.extend(stored.await?);

        if !added.is_empty() {
            let change = Change::Added(added.clone());
            self.announce(settings, infraction, Some(executor), change);
        }

        Ok(added)
    }

    /// Deletes evidence, with files that were only kept for it.
    ///
    /// # Arguments
    ///
    /// * `executor` - Who did it, or none when its message was deleted.
    pub async fn delete_evidence(
        self: &Arc<Self>,
        settings: &Arc<GuildSettings>,
        ids: &[i32],
        executor: Option<&Arc<Member>>,
    ) -> Result<Vec<Evidence>, Failure> {
        if ids.is_empty() {
            return Ok(Vec::new());
        }

        let mut connection = self.database.get().await?;
        let deleted = queries::delete(&mut connection, settings.id, ids).await?;
        let mut by_infraction: BTreeMap<i32, Vec<Evidence>> = BTreeMap::new();
        for item in &deleted {
            let own = by_infraction.entry(item.infraction_id).or_default();
            own.push(item.clone());
        }

        self.settle_files(settings.id, by_infraction.keys().copied().collect());

        for (id, items) in by_infraction {
            if let Some(infraction) = infractions::find(&mut connection, settings.id, id).await? {
                self.announce(settings, &infraction, executor, Change::Deleted(items));
            }
        }

        Ok(deleted)
    }

    /// Deletes the evidence whose messages were deleted, in servers that want that.
    pub async fn evidence_messages_deleted(
        self: &Arc<Self>,
        guild_id: GuildId,
        messages: &[MessageId],
    ) -> Result<(), Failure> {
        let settings = self.settings.guild(guild_id).await?;
        let media = &settings.data.infractions.media_evidence;
        if messages.is_empty() || !media.delete_with_message {
            return Ok(());
        }

        // Repaint's own deletions find nothing here, since it deletes the evidence first.
        let mut connection = self.database.get().await?;
        let ids = queries::ids_on(&mut connection, guild_id, messages).await?;
        drop(connection);

        // Discord's audit log leaves out webhooks' messages, so nobody can be named.
        self.delete_evidence(&settings, &ids, None).await?;

        Ok(())
    }

    /// Whether a member may delete evidence.
    pub fn can_manage_evidence(&self, settings: &GuildSettings, member: &Member) -> bool {
        let guild = self.cache.guild(settings.id);
        let permissions = self.cache.permissions(settings.id, member);
        let managers = &settings.data.infractions.evidence_manager_roles;
        guild.is_some_and(|guild| guild.owner_id == member.id())
            || permissions.intersects(Permissions::ADMINISTRATOR | Permissions::MANAGE_GUILD)
            || member.roles.iter().any(|id| names(managers, *id))
    }

    /// Shows a change of evidence in the infraction's log, or else in a log of its own.
    fn announce(
        self: &Arc<Self>,
        settings: &Arc<GuildSettings>,
        infraction: &Infraction,
        executor: Option<&Arc<Member>>,
        change: Change,
    ) {
        let app = Arc::clone(self);
        let settings = Arc::clone(settings);
        let infraction = infraction.clone();
        let executor = executor.cloned();
        self.tasks.spawn(async move {
            let shown = app.show_change(&settings, &infraction, executor.as_deref(), change);
            if let Err(failure) = shown.await {
                let guild_id = settings.id;
                let id = infraction.id;
                warning!(
                    "Couldn't show new evidence for infraction {id} in the logs of server \
                     {guild_id}: {failure}."
                );
            }
        });
    }

    async fn show_change(
        &self,
        settings: &GuildSettings,
        infraction: &Infraction,
        executor: Option<&Member>,
        change: Change,
    ) -> Result<(), Failure> {
        let evidence = self.evidence_of(settings.id, infraction.id).await?;
        let (target, giver) = self.people_of(infraction).await?;
        let mut variables = self.describe("target", settings.id, &target);
        variables.extend(infraction_variables(infraction));
        variables.extend(evidence_variables("infraction_evidence", &evidence, 1));

        let mut original = variables.clone();
        original.extend(self.describe("executor", settings.id, &giver));
        let is_shown = self.edit_log(settings, infraction, original).await?;
        let log = &settings.data.logging.evidence;
        let has_own_log = !log.destination.webhooks.is_empty();
        if is_shown && !(has_own_log && log.always_send) {
            return Ok(());
        }

        variables.extend(match (executor, self.cache.me()) {
            (Some(member), _) => member_variables("executor", &self.cache, settings.id, member),
            (None, Some(me)) => person_variables("executor", &me.user),
            (None, None) => Object::new(),
        });
        variables.insert(
            "infraction_log_url".to_owned(),
            infraction.log_message_url.clone().into(),
        );
        variables.insert("infraction_log_urls".to_owned(), log_links(infraction));
        let key = match &change {
            Change::Added(items) => {
                // Numbered where they are in the infraction's list.
                let first = (evidence.len() + 1).saturating_sub(items.len());
                variables.extend(evidence_variables("evidence_added", items, first));
                "logging.evidence_added"
            }
            Change::Deleted(items) => {
                variables.extend(evidence_variables("evidence_deleted", items, 1));
                let by_message = executor.is_none();
                variables.insert("evidence_message_deleted".to_owned(), by_message.into());
                "logging.evidence_deleted"
            }
        };

        let category = if has_own_log {
            Category::Evidence
        } else {
            Category::Infractions
        };
        self.send_log(settings, category, key, variables, &[]).await;

        Ok(())
    }

    /// Edits an infraction's log everywhere it was sent.
    ///
    /// # Returns
    ///
    /// Whether all of them could be.
    async fn edit_log(
        &self,
        settings: &GuildSettings,
        infraction: &Infraction,
        variables: Object,
    ) -> Result<bool, Failure> {
        let webhooks = &settings.data.logging.infractions.destination.webhooks;
        let copies = infraction.log_copy_urls.iter().flatten();
        let urls = infraction.log_message_url.iter().chain(copies);
        let copies: Vec<(&str, MessageId)> = urls
            .filter_map(|url| {
                let mut parts = url.rsplit('/');
                let message = parts.next()?;
                let channel = parts.next()?;
                let webhook = webhooks
                    .iter()
                    .find(|webhook| webhook.channel_id == channel)?;
                Some((webhook.url.as_str(), message.parse().ok()?))
            })
            .collect();
        if copies.is_empty() {
            return Ok(false);
        }

        let key = log_key(infraction.action);
        let Rendered::Ready { body, .. } = settings.render(&key, variables)? else {
            return Ok(false);
        };

        let edits = copies.into_iter().map(async |(url, id)| {
            let Some(webhook) = Webhook::parse(url) else {
                return false;
            };
            // It can't once the log is deleted or the server has another webhook.
            let edited = self.discord.edit_webhook_message(&webhook, id, &body, &[]);
            edited.await.is_ok()
        });

        let edited = futures_util::future::join_all(edits).await;

        Ok(edited.into_iter().all(|is_edited| is_edited))
    }
}

// Keeping what someone wrote as evidence.

/// A message to keep, with those its author sent before it.
pub struct MessageEvidence {
    /// As Discord sent it, if it's still there.
    pub message: Option<ReceivedMessage>,
    pub id: MessageId,
    pub author_id: UserId,
    pub channel_id: ChannelId,
}

impl MessageEvidence {
    /// Makes a transcript, or links to the message when that isn't possible.
    pub async fn save(self, app: &Arc<App>, settings: &Arc<GuildSettings>) -> NewEvidence {
        let channel_id = self.channel_id;
        let limit = settings.data.infractions.message_evidence_count;
        let limit = usize::try_from(limit).unwrap_or(1);
        let search = AuthorSearch {
            author_ids: &[self.author_id],
            channel_ids: &[channel_id],
            // Only older ones are found, so this includes the message itself.
            before_id: Some(MessageId::new(self.id.get() + 1)),
            after_id: None,
            limit: limit as u32,
        };

        let found = app.messages.search_by_author(settings.id, &search).await;
        let mut messages = found.unwrap_or_else(|error| {
            let place = Place {
                channel_id: Some(channel_id),
                ..Place::server(settings.id)
            };
            let operation = "Find a message's history for evidence.";
            app.report(&error.into(), operation, place);
            Vec::new()
        });

        // An old message may not be stored anymore, but Discord just sent it.
        if let Some(message) = &self.message
            && !messages.iter().any(|stored| stored.id == self.id)
        {
            messages.insert(0, message.stored(settings.id));
            messages.truncate(limit);
        }

        let new = NewTranscript {
            channel_id: Some(channel_id),
            title: "Message evidence",
            messages: &messages,
            has_replied: true,
        };

        let operation = "Create a transcript for evidence.";
        let url = app.transcript(settings, new, operation).await;

        NewEvidence {
            kind: EvidenceKind::Link,
            content: url
                .unwrap_or_default()
                .unwrap_or_else(|| message_url(settings.id, channel_id, self.id)),
        }
    }
}

pub(super) mod queries {
    use diesel::{
        ExpressionMethods, OptionalExtension, QueryDsl, QueryResult, Queryable,
        dsl::sql,
        sql_types::{Array, Bool, Nullable, Text},
    };
    use diesel_async::{AsyncPgConnection, RunQueryDsl};
    use jiff::Timestamp;
    use repaint_database::{
        CountedTable, next_id, next_ids,
        tables::{EvidenceKind, evidence_message, infraction_evidence},
    };
    use twilight_model::id::{
        Id,
        marker::{ChannelMarker, GuildMarker, MessageMarker},
    };

    use super::{Evidence, NewEvidence};
    use crate::lib::utils::{ChannelId, GuildId, MessageId, SavedId, UserId};

    /// A message that holds an infraction's files.
    #[expect(dead_code, reason = "whole rows are read")]
    #[derive(Clone, Debug, Queryable)]
    pub struct FilesMessage {
        #[diesel(deserialize_as = SavedId<GuildMarker>)]
        pub guild_id: GuildId,
        #[diesel(deserialize_as = SavedId<MessageMarker>)]
        pub message_id: MessageId,
        #[diesel(deserialize_as = SavedId<ChannelMarker>)]
        pub channel_id: ChannelId,
        pub webhook_id: String,
        pub infraction_id: i32,
        pub attachment_ids: Option<Vec<String>>,
        /// Whether its files have to go, whatever the server's settings say.
        pub erase: bool,
        /// How often deleting its files failed.
        pub attempts: i32,
        pub retry_at: Timestamp,
        pub created_at: Timestamp,
    }

    pub async fn list(
        connection: &mut AsyncPgConnection,
        guild_id: GuildId,
        infraction_id: i32,
    ) -> QueryResult<Vec<Evidence>> {
        infraction_evidence::table
            .filter(infraction_evidence::guild_id.eq(guild_id.to_string()))
            .filter(infraction_evidence::infraction_id.eq(infraction_id))
            .order((
                infraction_evidence::created_at.asc(),
                infraction_evidence::id.asc(),
            ))
            .load(connection)
            .await
    }

    pub async fn store(
        connection: &mut AsyncPgConnection,
        guild_id: GuildId,
        infraction_id: i32,
        author_id: UserId,
        items: &[NewEvidence],
    ) -> QueryResult<Vec<Evidence>> {
        let guild_id = guild_id.to_string();
        let count = i32::try_from(items.len()).unwrap_or(i32::MAX);
        let table = CountedTable::InfractionEvidence;

        // They count up in the given order, which lists fall back to.
        let ids = next_ids(connection, &guild_id, table, count).await?;
        let now = Timestamp::now();
        let rows: Vec<_> = ids
            .zip(items)
            .map(|(id, item)| {
                (
                    infraction_evidence::id.eq(id),
                    infraction_evidence::guild_id.eq(&guild_id),
                    infraction_evidence::infraction_id.eq(infraction_id),
                    infraction_evidence::author_id.eq(author_id.to_string()),
                    infraction_evidence::kind.eq(item.kind),
                    infraction_evidence::content.eq(&item.content),
                    infraction_evidence::created_at.eq(now),
                )
            })
            .collect();

        diesel::insert_into(infraction_evidence::table)
            .values(rows)
            .returning(infraction_evidence::all_columns)
            .get_results(connection)
            .await
    }

    pub async fn delete(
        connection: &mut AsyncPgConnection,
        guild_id: GuildId,
        ids: &[i32],
    ) -> QueryResult<Vec<Evidence>> {
        diesel::delete(infraction_evidence::table)
            .filter(infraction_evidence::guild_id.eq(guild_id.to_string()))
            .filter(infraction_evidence::id.eq_any(ids))
            .returning(infraction_evidence::all_columns)
            .get_results(connection)
            .await
    }

    /// Gets the evidence whose files are on some messages.
    pub async fn ids_on(
        connection: &mut AsyncPgConnection,
        guild_id: GuildId,
        messages: &[MessageId],
    ) -> QueryResult<Vec<i32>> {
        let messages: Vec<_> = messages.iter().map(ToString::to_string).collect();
        infraction_evidence::table
            .filter(infraction_evidence::guild_id.eq(guild_id.to_string()))
            .filter(infraction_evidence::message_id.eq_any(messages))
            .select(infraction_evidence::id)
            .load(connection)
            .await
    }

    /// Gets the files on a message that still back something.
    pub async fn files_in_use(
        connection: &mut AsyncPgConnection,
        guild_id: GuildId,
        message_id: MessageId,
    ) -> QueryResult<Vec<String>> {
        let files: Vec<Option<Vec<String>>> = infraction_evidence::table
            .filter(infraction_evidence::guild_id.eq(guild_id.to_string()))
            .filter(infraction_evidence::message_id.eq(message_id.to_string()))
            .select(infraction_evidence::attachment_ids)
            .load(connection)
            .await?;
        Ok(files.into_iter().flatten().flatten().collect())
    }

    pub async fn message(
        connection: &mut AsyncPgConnection,
        guild_id: GuildId,
        message_id: MessageId,
    ) -> QueryResult<Option<FilesMessage>> {
        evidence_message::table
            .filter(evidence_message::guild_id.eq(guild_id.to_string()))
            .filter(evidence_message::message_id.eq(message_id.to_string()))
            .first(connection)
            .await
            .optional()
    }

    /// Gets the last message that files of an infraction were posted with.
    pub async fn latest_message(
        connection: &mut AsyncPgConnection,
        guild_id: GuildId,
        infraction_id: i32,
    ) -> QueryResult<Option<FilesMessage>> {
        evidence_message::table
            .filter(evidence_message::guild_id.eq(guild_id.to_string()))
            .filter(evidence_message::infraction_id.eq(infraction_id))
            .order(evidence_message::created_at.desc())
            .first(connection)
            .await
            .optional()
    }

    pub async fn messages_of(
        connection: &mut AsyncPgConnection,
        guild_id: GuildId,
        infraction_ids: &[i32],
    ) -> QueryResult<Vec<FilesMessage>> {
        evidence_message::table
            .filter(evidence_message::guild_id.eq(guild_id.to_string()))
            .filter(evidence_message::infraction_id.eq_any(infraction_ids))
            .load(connection)
            .await
    }

    /// Gets messages with files that nothing needs anymore and that are due to be tried.
    pub async fn unsettled(
        connection: &mut AsyncPgConnection,
        guild_ids: &[String],
        limit: i64,
    ) -> QueryResult<Vec<FilesMessage>> {
        // shortcut: compares every message of these servers, mark them when their evidence is
        // deleted once that's slow.
        let has_unused = sql::<Bool>(
            r#"cardinality("EvidenceMessage".attachment_ids) <> (
            SELECT COALESCE(SUM(cardinality(evidence.attachment_ids)), 0)
            FROM "InfractionEvidence" AS evidence
            WHERE evidence.guild_id = "EvidenceMessage".guild_id
                AND evidence.message_id = "EvidenceMessage".message_id
        )"#,
        );

        evidence_message::table
            .filter(evidence_message::guild_id.eq_any(guild_ids))
            .filter(evidence_message::retry_at.le(Timestamp::now()))
            .filter(has_unused)
            .order(evidence_message::retry_at.asc())
            .limit(limit)
            .load(connection)
            .await
    }

    /// Remembers which files a message holds, besides those it's known to.
    pub async fn remember_message(
        connection: &mut AsyncPgConnection,
        guild_id: GuildId,
        infraction_id: i32,
        (channel_id, message_id): (ChannelId, MessageId),
        webhook_id: String,
        added: &[String],
    ) -> QueryResult<()> {
        diesel::insert_into(evidence_message::table)
            .values((
                evidence_message::guild_id.eq(guild_id.to_string()),
                evidence_message::message_id.eq(message_id.to_string()),
                evidence_message::channel_id.eq(channel_id.to_string()),
                evidence_message::webhook_id.eq(webhook_id),
                evidence_message::infraction_id.eq(infraction_id),
                evidence_message::attachment_ids.eq(added),
            ))
            .on_conflict((evidence_message::guild_id, evidence_message::message_id))
            .do_update()
            .set(
                evidence_message::attachment_ids.eq(sql::<Nullable<Array<Text>>>(
                    r#""EvidenceMessage".attachment_ids || excluded.attachment_ids"#,
                )),
            )
            .execute(connection)
            .await
            .map(drop)
    }

    /// Saves the evidence that some files are.
    pub async fn store_files(
        connection: &mut AsyncPgConnection,
        guild_id: GuildId,
        infraction_id: i32,
        author_id: UserId,
        (channel_id, message_id): (ChannelId, MessageId),
        files: &[String],
    ) -> QueryResult<Evidence> {
        let server = guild_id.to_string();
        let content = format!("https://discord.com/channels/{server}/{channel_id}/{message_id}");
        let id = next_id(connection, &server, CountedTable::InfractionEvidence).await?;

        diesel::insert_into(infraction_evidence::table)
            .values((
                infraction_evidence::id.eq(id),
                infraction_evidence::guild_id.eq(server),
                infraction_evidence::infraction_id.eq(infraction_id),
                infraction_evidence::author_id.eq(author_id.to_string()),
                infraction_evidence::kind.eq(EvidenceKind::Media),
                infraction_evidence::content.eq(content),
                infraction_evidence::message_id.eq(message_id.to_string()),
                infraction_evidence::attachment_ids.eq(files),
            ))
            .returning(infraction_evidence::all_columns)
            .get_result(connection)
            .await
    }

    /// Remembers which files are left on a message, or forgets it when none are.
    pub async fn keep_files(
        connection: &mut AsyncPgConnection,
        message: &FilesMessage,
        kept: &[String],
    ) -> QueryResult<()> {
        let guild_id = message.guild_id.to_string();
        let message_id = message.message_id.to_string();
        let key = (guild_id, message_id);
        if kept.is_empty() {
            diesel::delete(evidence_message::table.find(key))
                .execute(connection)
                .await?;
        } else {
            diesel::update(evidence_message::table.find(key))
                .set((
                    evidence_message::attachment_ids.eq(kept),
                    evidence_message::erase.eq(false),
                    evidence_message::attempts.eq(0),
                ))
                .execute(connection)
                .await?;
        }

        Ok(())
    }

    pub async fn postpone(
        connection: &mut AsyncPgConnection,
        message: &FilesMessage,
        attempts: i32,
        at: Timestamp,
    ) -> QueryResult<()> {
        let key = (message.guild_id.to_string(), message.message_id.to_string());
        diesel::update(evidence_message::table.find(key))
            .set((
                evidence_message::attempts.eq(attempts),
                evidence_message::retry_at.eq(at),
            ))
            .execute(connection)
            .await
            .map(drop)
    }

    /// Compares a saved webhook with one from the settings.
    pub fn is_from<Kind>(message: &FilesMessage, webhook: Id<Kind>) -> bool {
        message.webhook_id == webhook.to_string()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn splits_links_from_text() {
        let text = "seen in <https://a.example/x> and HTTPS://b.example http:// too";
        let items: Vec<_> = split_evidence(text.split(' '))
            .into_iter()
            .map(|item| (item.kind, item.content))
            .collect();
        let of = |kind, content: &str| (kind, content.to_owned());
        assert_eq!(
            items,
            [
                of(EvidenceKind::Text, "seen in"),
                of(EvidenceKind::Link, "https://a.example/x"),
                of(EvidenceKind::Text, "and"),
                of(EvidenceKind::Link, "HTTPS://b.example"),
                of(EvidenceKind::Text, "http:// too"),
            ]
        );
    }
}
