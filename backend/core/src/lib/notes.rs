//! What moderators write about members, for each other.

use std::sync::Arc;

use diesel::Queryable;
use jiff::Timestamp;
use repaint_responses::Object;
use repaint_text::{length, trim};
use serde_json::json;
use twilight_model::id::marker::{GuildMarker, UserMarker};

use crate::{
    app::App,
    lib::{
        cache::{Member, User},
        handling::{Failure, Reply, page_rows},
        infractions::Person,
        settings::GuildSettings,
        utils::{GuildId, SavedId, UserId},
        variables::{member_variables, object, seconds},
    },
};

pub const MAX_NOTE_LENGTH: usize = 1_000;

/// How the IDs of the buttons that turn pages start.
pub const BUTTONS: &str = "nl:";

const PAGE_SIZE: i64 = 5;

/// A note on someone.
#[expect(dead_code, reason = "whole rows are read")]
#[derive(Clone, Debug, Queryable)]
pub struct Note {
    pub id: i32,
    #[diesel(deserialize_as = SavedId<GuildMarker>)]
    pub guild_id: GuildId,
    #[diesel(deserialize_as = SavedId<UserMarker>)]
    pub target_id: UserId,
    #[diesel(deserialize_as = SavedId<UserMarker>)]
    pub author_id: UserId,
    pub content: String,
    pub created_at: Timestamp,
    pub updated_at: Option<Timestamp>,
}

impl Note {
    fn variables(&self) -> Object {
        object!({
            "note_id": self.id,
            "note_content": self.content,
            "note_author_id": self.author_id,
        })
    }
}

/// Checks a note's text, or gets the message that says why it can't be used.
fn check(content: Option<&str>) -> Result<&str, &'static str> {
    let content = content.map(trim).unwrap_or_default();
    if content.is_empty() {
        return Err("note.content_required");
    }
    if length(content) > MAX_NOTE_LENGTH {
        return Err("note.content_too_long");
    }
    Ok(content)
}

impl App {
    /// Shows the notes on someone.
    ///
    /// # Arguments
    ///
    /// * `viewer` - Who asked, and the only one who can turn its pages.
    /// * `page` - The page, from 1. One that's too far gets the last.
    pub async fn list_notes(
        &self,
        settings: &GuildSettings,
        target: Arc<User>,
        viewer: &Member,
        page: i64,
    ) -> Result<Reply, Failure> {
        let (guild_id, target_id) = (settings.id, target.id);
        let mut connection = self.database.get().await?;
        let total = queries::count(&mut connection, guild_id, target_id).await?;
        let pages = (total + PAGE_SIZE - 1).div_euclid(PAGE_SIZE).max(1);
        let page = page.clamp(1, pages);
        let first = (page - 1) * PAGE_SIZE;
        let notes = queries::list(&mut connection, guild_id, target_id, first, PAGE_SIZE).await?;
        drop(connection);

        let mut variables = member_variables("executor", &self.cache, guild_id, viewer);
        let target = self.person(guild_id, target).await;
        variables.extend(self.describe("target", guild_id, &target));
        let authors = notes.iter().map(|note| note.author_id);
        let authors = self.people(guild_id, authors).await?;
        let entries: Vec<_> = notes
            .iter()
            .map(|note| {
                json!({
                    "id": note.id,
                    "content": note.content,
                    "author_id": note.author_id,
                    "author_username": authors[&note.author_id].user().username,
                    "created_timestamp": seconds(note.created_at),
                    "updated_timestamp": note.updated_at.map(seconds),
                })
            })
            .collect();
        variables.extend(object!({
            "note_list_page": page,
            "note_list_total_pages": pages,
            "note_list_total_results": total,
            "note_list_entries": entries,
        }));
        if total == 0 {
            return settings.reply("note.list_empty", variables);
        }
        let state = format!("{}:{target_id}", viewer.id());
        let reply = settings.reply("note.list", variables)?;
        Ok(reply.with_rows(page_rows(BUTTONS, &state, page, pages)))
    }

    pub async fn add_note(
        &self,
        settings: &GuildSettings,
        target: Arc<User>,
        content: Option<&str>,
        executor: &Member,
    ) -> Result<Reply, Failure> {
        let guild_id = settings.id;
        let mut variables = member_variables("executor", &self.cache, guild_id, executor);
        let content = match check(content) {
            Ok(content) => content,
            Err(key) => return settings.reply(key, variables),
        };
        let mut connection = self.database.get().await?;
        let author_id = executor.id();
        let note = queries::add(&mut connection, guild_id, target.id, author_id, content).await?;
        drop(connection);
        let target = self.person(guild_id, target).await;
        variables.extend(self.describe("target", guild_id, &target));
        variables.extend(note.variables());
        settings.reply("note.added", variables)
    }

    pub async fn edit_note(
        &self,
        settings: &GuildSettings,
        id: i32,
        content: Option<&str>,
        executor: &Member,
    ) -> Result<Reply, Failure> {
        let variables = member_variables("executor", &self.cache, settings.id, executor);
        let content = match check(content) {
            Ok(content) => content,
            Err(key) => return settings.reply(key, variables),
        };
        let mut connection = self.database.get().await?;
        let note = queries::edit(&mut connection, settings.id, id, content).await?;
        answer(settings, "note.edited", note, variables)
    }

    pub async fn remove_note(
        &self,
        settings: &GuildSettings,
        id: i32,
        executor: &Member,
    ) -> Result<Reply, Failure> {
        let variables = member_variables("executor", &self.cache, settings.id, executor);
        let mut connection = self.database.get().await?;
        let note = queries::remove(&mut connection, settings.id, id).await?;
        answer(settings, "note.removed", note, variables)
    }

    /// Finds a user as a member, if they're in the server.
    pub async fn person(&self, guild_id: GuildId, user: Arc<User>) -> Person {
        let member = self.discord.member(guild_id, user.id).await;
        let member = member.ok().flatten();
        member.map_or(Person::User(user), Person::Member)
    }
}

fn answer(
    settings: &GuildSettings,
    key: &str,
    note: Option<Note>,
    mut variables: Object,
) -> Result<Reply, Failure> {
    let Some(note) = note else {
        return settings.reply("note.not_found", variables);
    };
    variables.extend(note.variables());
    settings.reply(key, variables)
}

mod queries {
    use diesel::{ExpressionMethods, OptionalExtension, QueryDsl, QueryResult};
    use diesel_async::{AsyncPgConnection, RunQueryDsl};
    use jiff::Timestamp;
    use repaint_database::{CountedTable, next_id, tables::moderator_note};

    use super::Note;
    use crate::lib::utils::{GuildId, UserId};

    pub async fn count(
        connection: &mut AsyncPgConnection,
        guild_id: GuildId,
        target_id: UserId,
    ) -> QueryResult<i64> {
        moderator_note::table
            .filter(moderator_note::guild_id.eq(guild_id.to_string()))
            .filter(moderator_note::target_id.eq(target_id.to_string()))
            .count()
            .get_result(connection)
            .await
    }

    /// Gets part of the notes on someone, newest first.
    pub async fn list(
        connection: &mut AsyncPgConnection,
        guild_id: GuildId,
        target_id: UserId,
        skipped: i64,
        limit: i64,
    ) -> QueryResult<Vec<Note>> {
        moderator_note::table
            .filter(moderator_note::guild_id.eq(guild_id.to_string()))
            .filter(moderator_note::target_id.eq(target_id.to_string()))
            .order((moderator_note::created_at.desc(), moderator_note::id.desc()))
            .offset(skipped)
            .limit(limit)
            .load(connection)
            .await
    }

    pub async fn add(
        connection: &mut AsyncPgConnection,
        guild_id: GuildId,
        target_id: UserId,
        author_id: UserId,
        content: &str,
    ) -> QueryResult<Note> {
        let guild_id = guild_id.to_string();
        let id = next_id(connection, &guild_id, CountedTable::ModeratorNote).await?;
        diesel::insert_into(moderator_note::table)
            .values((
                moderator_note::id.eq(id),
                moderator_note::guild_id.eq(guild_id),
                moderator_note::target_id.eq(target_id.to_string()),
                moderator_note::author_id.eq(author_id.to_string()),
                moderator_note::content.eq(content),
            ))
            .returning(moderator_note::all_columns)
            .get_result(connection)
            .await
    }

    pub async fn edit(
        connection: &mut AsyncPgConnection,
        guild_id: GuildId,
        id: i32,
        content: &str,
    ) -> QueryResult<Option<Note>> {
        diesel::update(moderator_note::table)
            .filter(moderator_note::guild_id.eq(guild_id.to_string()))
            .filter(moderator_note::id.eq(id))
            .set((
                moderator_note::content.eq(content),
                moderator_note::updated_at.eq(Timestamp::now()),
            ))
            .returning(moderator_note::all_columns)
            .get_result(connection)
            .await
            .optional()
    }

    pub async fn remove(
        connection: &mut AsyncPgConnection,
        guild_id: GuildId,
        id: i32,
    ) -> QueryResult<Option<Note>> {
        diesel::delete(moderator_note::table)
            .filter(moderator_note::guild_id.eq(guild_id.to_string()))
            .filter(moderator_note::id.eq(id))
            .returning(moderator_note::all_columns)
            .get_result(connection)
            .await
            .optional()
    }
}
