//! Lists of a member's infractions.

use std::{
    collections::{BTreeSet, HashMap},
    sync::Arc,
};

use futures_util::future::join_all;
use repaint_database::tables::{InfractionAction, InfractionFlag};
use repaint_responses::Object;

use super::{Infraction, Person, log_links, queries, queries::Listed};
use crate::{
    app::App,
    cache::member::{Member, User},
    commands,
    handling::{Failure, Reply, page_rows},
    ids::{GuildId, UserId},
    settings::GuildSettings,
    text::shorten,
    variables::{iso, member_variables, object, seconds},
};

/// How the IDs of the buttons that turn pages start.
pub const BUTTONS: &str = "il:";

/// The most of a reason that a list shows.
const REASON_LENGTH: usize = 256;

/// How an infraction came to be.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Source {
    Manual,
    Automatic,
    Native,
    Quick,
}

impl Source {
    pub const ALL: [Self; 4] = [Self::Manual, Self::Automatic, Self::Native, Self::Quick];

    pub fn name(self) -> &'static str {
        self.flag().map_or("Manual", InfractionFlag::name)
    }

    /// Gets the flag its infractions have. A moderator's own have none.
    pub fn flag(self) -> Option<InfractionFlag> {
        match self {
            Self::Manual => None,
            Self::Automatic => Some(InfractionFlag::Automatic),
            Self::Native => Some(InfractionFlag::Native),
            Self::Quick => Some(InfractionFlag::Quick),
        }
    }

    pub fn parse(text: &str) -> Option<Self> {
        let mut all = Self::ALL.into_iter();
        all.find(|source| source.name().eq_ignore_ascii_case(text))
    }
}

/// Reads the name of a punishment.
pub fn parse_action(text: &str) -> Option<InfractionAction> {
    let mut all = InfractionAction::ALL.iter().copied();
    all.find(|action| action.name().eq_ignore_ascii_case(text))
}

/// Which infractions to list.
#[derive(Clone, Copy, Debug, Default)]
pub struct Filters {
    pub action: Option<InfractionAction>,
    pub source: Option<Source>,
    pub moderator_id: Option<UserId>,
}

impl App {
    /// Lists someone's infractions, newest first. Who may not see others' gets their own.
    ///
    /// # Arguments
    ///
    /// * `viewer` - Who asked, and the only one who can turn its pages.
    /// * `page` - The page, from 1. One that's too far gets the last.
    pub async fn list_infractions(
        &self,
        settings: &GuildSettings,
        target: Arc<User>,
        viewer: &Arc<Member>,
        filters: Filters,
        page: i64,
    ) -> Result<Reply, Failure> {
        let guild_id = settings.id;
        let can_inspect = self
            .may_use(settings, viewer, &commands::INSPECT_INFRACTION)
            .await?
            || (settings.data.is_command_on(commands::VIEW_INFRACTIONS.name)
                && self
                    .may_use(settings, viewer, &commands::VIEW_INFRACTIONS)
                    .await?);
        let target = if can_inspect {
            target
        } else {
            Arc::clone(&viewer.user)
        };

        let size = settings.data.infractions.list_page_size;
        let listed = Listed {
            guild_id,
            target_id: target.id,
            action: filters.action,
            flag: filters.source.map(Source::flag),
            executor_id: filters.moderator_id,
        };
        let mut connection = self.database.get().await?;
        let total = queries::count_listed(&mut connection, listed).await?;
        let pages = (total + size - 1).div_euclid(size).max(1);
        let page = page.clamp(1, pages);
        let found = if total == 0 {
            Vec::new()
        } else {
            let first = (page - 1) * size;
            queries::list_listed(&mut connection, listed, first, size).await?
        };
        drop(connection);

        let target_id = target.id;
        let target = self.person(guild_id, target).await;
        let mut variables = member_variables("executor", &self.cache, guild_id, viewer);
        variables.extend(self.describe("target", guild_id, &target));
        let executors = self.people(
            guild_id,
            found.iter().map(|infraction| infraction.executor_id),
        );
        let executors = executors.await?;
        let entries: Vec<_> = found
            .iter()
            .map(|infraction| {
                let executor = &executors[&infraction.executor_id];
                self.list_entry(infraction, executor)
            })
            .collect();
        variables.extend(object!({
            "executor_is_moderator": can_inspect,
            "infraction_list_page": page,
            "infraction_list_total_pages": pages,
            "infraction_list_total_results": total,
            "infraction_list_is_first_page": page == 1,
            "infraction_list_is_last_page": page == pages,
            "infraction_list_action_filter": filters.action.map(InfractionAction::name),
            "infraction_list_source_filter": filters.source.map(Source::name),
            "infraction_list_moderator_filter": filters.moderator_id,
            "infraction_list_entries": entries,
        }));
        if total == 0 {
            return settings.reply("list_infractions.empty", variables);
        }

        let reply = settings.reply("list_infractions.result", variables)?;
        let state = list_state([viewer.id(), target_id], filters);
        Ok(reply.with_rows(page_rows(BUTTONS, &state, page, pages)))
    }

    /// Finds a user who has to exist.
    pub async fn known_user(&self, id: UserId) -> Result<Arc<User>, Failure> {
        let missing = || Failure::Other(format!("Discord knows no user {id}"));
        self.discord.user(id).await?.ok_or_else(missing)
    }

    /// Finds members and users, by their ID.
    pub async fn people(
        &self,
        guild_id: GuildId,
        ids: impl Iterator<Item = UserId>,
    ) -> Result<HashMap<UserId, Person>, Failure> {
        let ids: BTreeSet<_> = ids.collect();
        let found = join_all(ids.into_iter().map(async |id| {
            if let Ok(Some(member)) = self.discord.member(guild_id, id).await {
                return Ok((id, Person::Member(member)));
            }
            Ok((id, Person::User(self.known_user(id).await?)))
        }));
        found.await.into_iter().collect()
    }

    /// Describes an infraction in a list.
    pub fn list_entry(&self, infraction: &Infraction, executor: &Person) -> Object {
        let (created, expires) = (infraction.created_at, infraction.expires_at);
        let ends = expires.map(seconds);
        let (action, id) = (infraction.action.name(), infraction.id);
        let reason = infraction.reason.as_deref();
        let shown = shorten(reason.unwrap_or("No reason provided."), REASON_LENGTH);
        let short = reason.filter(|reason| !reason.is_empty());
        let name = &executor.user().username;
        let is = |flag| infraction.flag == Some(flag);

        let mut entry = self.describe("executor", infraction.guild_id, executor);
        entry.extend(object!({
            "title": format!("{action} #{id}, by @{name} ({})", executor.id()),
            "value": format!("{shown} - <t:{}>", seconds(created)),
            "id": id,
            "audit_log_id": infraction.audit_log_id,
            "log_url": infraction.log_message_url,
            "log_urls": log_links(infraction),
            "action": action,
            "flag": infraction.flag.map(InfractionFlag::name),
            "source": infraction.flag.map_or("Manual", InfractionFlag::name),
            "reason": reason,
            "reason_truncated": short.map(|reason| shorten(reason, REASON_LENGTH)),
            "created_at": iso(created),
            "created_timestamp": seconds(created),
            "expires_at": expires.map(iso),
            "expires_timestamp": ends,
            "expires_in": ends.map(|ends| format!("<t:{ends}:R>")),
            "is_permanent": expires.is_none(),
            "duration_ms": expires
                .map(|expires| expires.as_millisecond() - created.as_millisecond()),
            "is_quick": is(InfractionFlag::Quick),
            "is_native": is(InfractionFlag::Native),
            "is_automatic": is(InfractionFlag::Automatic),
        }));
        entry
    }
}

/// Writes all it takes to make a list again, for its buttons.
fn list_state(ids: [UserId; 2], filters: Filters) -> String {
    let [viewer_id, target_id] = ids;
    let moderator = filters.moderator_id.map(|id| id.to_string());
    let moderator = moderator.as_deref().unwrap_or("*");
    let action = filters.action.map_or("*", InfractionAction::name);
    let source = filters.source.map_or("*", Source::name);
    format!("{viewer_id}:{target_id}:{moderator}:{action}:{source}")
}
