//! What rules, punishments and thresholds can do besides punishing: send messages, and change
//! roles.

use std::{collections::BTreeSet, sync::Arc, time::Duration};

use repaint_config::{Delivery, resolve_id};
use repaint_responses::Object;
use serde_json::json;
use twilight_model::guild::Permissions;

use crate::{
    app::App,
    lib::{
        cache::Member,
        discord::SentMessage,
        error_log::Problem,
        handling::{Failure, Place},
        utils::{ChannelId, GuildId, RoleId},
    },
};

/// How an action changes a member's roles.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RoleChange {
    Add,
    Remove,
    /// Replaces the roles Repaint can change.
    Set,
}

impl App {
    /// Posts an action's message where its settings say. None means that the variable they name
    /// holds no channel.
    pub async fn post_action_message(
        self: &Arc<Self>,
        guild_id: GuildId,
        delivery: &Delivery,
        mut body: Object,
        variables: &Object,
    ) -> Result<Option<SentMessage>, Failure> {
        let channel_id = resolve_id(&delivery.channel_id, variables);
        let Some(channel_id) = channel_id.and_then(|id| id.parse::<ChannelId>().ok()) else {
            return Ok(None);
        };

        let channel = self
            .discord
            .channel(guild_id, channel_id)
            .await?
            .ok_or(Failure::Setting(Problem::ChannelConfiguration))?;

        let reference = delivery.reference_id.as_deref();
        if let Some(id) = reference.and_then(|id| resolve_id(id, variables)) {
            let reference = json!({ "message_id": id, "fail_if_not_exists": false });
            body.insert("message_reference".to_owned(), reference);
        }

        let sent = self.discord.create_message(channel.id, &body, &[]).await?;

        if let Some(after) = delivery.delete_after_ms {
            let app = Arc::clone(self);

            // Not one of the app's tasks, so shutting down doesn't wait for it.
            tokio::spawn(async move {
                tokio::time::sleep(Duration::from_millis(after.max(0) as u64)).await;
                let deleted = app.discord.delete_message(sent.channel_id, sent.id, None);
                match deleted.await {
                    Err(error) if !error.is_not_found() => {
                        let place = Place {
                            guild_id: Some(guild_id),
                            channel_id: Some(sent.channel_id),
                            ..Place::default()
                        };
                        app.report(&error.into(), "Could not delete an action message.", place);
                    }
                    _ => {}
                }
            });
        }

        Ok(Some(sent))
    }

    /// Changes a member's roles.
    ///
    /// # Returns
    ///
    /// The member with their new roles.
    ///
    /// # Errors
    ///
    /// Returns an error when Repaint isn't allowed to change one of the roles or the member.
    pub async fn change_roles(
        &self,
        guild_id: GuildId,
        member: &Arc<Member>,
        change: RoleChange,
        roles: &[String],
        reason: &str,
    ) -> Result<Arc<Member>, Failure> {
        let cache = &self.cache;
        let refused = || Failure::Setting(Problem::RoleConfiguration);
        let myself = self.myself(guild_id).await?;
        let may_manage = cache
            .permissions(guild_id, &myself)
            .contains(Permissions::MANAGE_ROLES);
        if !may_manage || !cache.outranks(guild_id, &myself, member) {
            return Err(refused());
        }

        let highest = cache.highest_role(guild_id, &myself).ok_or_else(refused)?;
        let is_editable = |id: RoleId| {
            let role = cache.role(guild_id, id);
            role.is_some_and(|role| {
                // Of two in the same place, the older one is higher.
                let is_below = (role.position, std::cmp::Reverse(role.id))
                    < (highest.position, std::cmp::Reverse(highest.id));
                id != guild_id.cast() && !role.managed && is_below
            })
        };

        let roles: BTreeSet<RoleId> = roles.iter().filter_map(|id| id.parse().ok()).collect();
        if !roles.iter().all(|id| is_editable(*id)) {
            return Err(refused());
        }

        let current: BTreeSet<RoleId> = member.roles.iter().copied().collect();
        let next: BTreeSet<RoleId> = match change {
            RoleChange::Add => current.union(&roles).copied().collect(),
            RoleChange::Remove => current.difference(&roles).copied().collect(),
            RoleChange::Set => {
                let kept = current.iter().copied().filter(|id| !is_editable(*id));
                kept.chain(roles.iter().copied()).collect()
            }
        };
        if next == current {
            return Ok(Arc::clone(member));
        }

        let changes = json!({ "roles": next });
        let changed = self
            .discord
            .edit_member(guild_id, member.id(), &changes, Some(reason))
            .await?;

        Ok(changed.unwrap_or_else(|| Arc::clone(member)))
    }
}
