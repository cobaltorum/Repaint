//! Logs of members who join, leave or change.

use repaint_config::logging::MemberEvent;

use super::{
    Category, Subject,
    changes::{SHORT_LENGTH, Values, change_variables},
};
use crate::{
    app::App,
    cache::{Changed, member::Member},
    handling::Failure,
    ids::{GuildId, UserId, created_at},
    images,
    text::shorten,
    variables::object,
};

impl App {
    pub async fn log_member(
        &self,
        event: MemberEvent,
        guild_id: GuildId,
        user_id: UserId,
        changed: &Changed<Member>,
    ) -> Result<(), Failure> {
        let settings = self.settings.guild(guild_id).await?;
        let log = &settings.data.logging.members;
        if log.destination.webhooks.is_empty() || !log.events.contains(&event) {
            return Ok(());
        }

        let (before, member) = match event {
            MemberEvent::Leave => (None, changed.before.as_deref()),
            _ => (changed.before.as_deref(), changed.after.as_deref()),
        };
        let user = member.map(|member| member.user.clone());
        let user = user.or_else(|| self.cache.user(user_id));
        let roles: Vec<_> = member
            .into_iter()
            .chain(before)
            .flat_map(|member| member.roles.iter().copied())
            .collect();
        let subject = Subject {
            user_id: Some(user_id),
            is_bot: user.as_ref().is_some_and(|user| user.bot),
            roles: Some(&roles),
            ..Subject::default()
        };
        if self.is_log_ignored(&settings, Category::Members, subject) {
            return Ok(());
        }

        let name = match (member, &user) {
            (Some(member), _) => member.display_name(),
            (None, Some(user)) => user.display_name(),
            (None, None) => "Unknown member",
        };
        let avatar = match (member, &user) {
            (Some(member), _) => images::member_avatar(guild_id, member),
            (None, Some(user)) => images::avatar(user),
            (None, None) => String::new(),
        };
        let joined = member.and_then(|member| member.joined_at);
        let roles = member
            .map(|member| mentions(member, " "))
            .unwrap_or_default();
        let mut variables = object!({
            "target_name": name,
            "target_avatar_url": avatar,
            "account_created_timestamp": (created_at(user_id) / 1_000).to_string(),
            "joined_timestamp": joined.map_or_else(String::new, |at| at.as_secs().to_string()),
            "member_roles": shorten(&roles, SHORT_LENGTH),
            "target_id": user_id,
            "target_mention": format!("<@{user_id}>"),
        });
        let event = match event {
            MemberEvent::Join => "member_join",
            MemberEvent::Leave => "member_leave",
            MemberEvent::Update => {
                let (before, after) = (before.map(values), member.map(values));
                if before.is_none() || after.is_none() || before == after {
                    return Ok(());
                }
                variables.extend(change_variables(before.as_ref(), after.as_ref()));
                "member_update"
            }
        };
        self.send_event_log(&settings, Category::Members, event, variables)
            .await;
        Ok(())
    }
}

fn mentions(member: &Member, separator: &str) -> String {
    let roles = member.roles.iter().map(|id| format!("<@&{id}>"));
    roles.collect::<Vec<_>>().join(separator)
}

fn values(member: &Member) -> Values {
    let mut roles = member.roles.to_vec();
    // By their text, as the TypeScript version did.
    roles.sort_unstable_by_key(ToString::to_string);
    let roles: Vec<_> = roles.iter().map(|id| format!("<@&{id}>")).collect();
    vec![
        (
            "Nickname",
            member.nick.as_deref().unwrap_or("None").to_owned(),
        ),
        (
            "Roles",
            if roles.is_empty() {
                "None".to_owned()
            } else {
                roles.join(", ")
            },
        ),
    ]
}
