//! Deleting the messages of someone who's being punished.

use std::sync::Arc;

use repaint_database::tables::EvidenceKind;
use serde_json::{Value, json};
use twilight_model::guild::Permissions;

use super::NewEvidence;
use crate::{
    app::App,
    cache::member::Member,
    handling::{Failure, Flag, Place, Reply},
    ids::{ChannelId, MessageId, UserId},
    purge::{Purge, PurgeCause},
    settings::GuildSettings,
    variables::{member_variables, object},
};

/// The most messages that go with a punishment.
const MOST: f64 = 100.0;

/// What it takes to delete someone's messages.
pub const PURGE_PERMISSIONS: Permissions = Permissions::VIEW_CHANNEL
    .union(Permissions::READ_MESSAGE_HISTORY)
    .union(Permissions::MANAGE_MESSAGES);

pub const PURGE_FLAG: Flag = Flag::value(&["messages", "m", "purge"]);

pub fn purge_option() -> Value {
    json!({
        "name": "purge",
        "type": 4,
        "description": "Delete the target's last messages in this channel, from 1 to 100.",
        "required": false,
        "min_value": 1,
        "max_value": MOST as u8,
    })
}

/// Messages to delete along with a punishment.
pub struct PurgeRequest<'a> {
    pub count: Option<f64>,
    pub channel_id: Option<ChannelId>,
    pub target_id: UserId,
    /// The target's message that the command replied to, which goes first.
    pub replied_id: Option<MessageId>,
    pub executor: &'a Arc<Member>,
}

/// Messages that go once their author is punished.
pub struct PreparedPurge {
    channel_id: ChannelId,
    target_id: UserId,
    replied_id: Option<MessageId>,
    count: usize,
    executor: Arc<Member>,
}

impl App {
    /// Checks whether messages can be deleted along with a punishment.
    ///
    /// # Returns
    ///
    /// What to delete, if anything was asked for, or the reply that says why they can't be.
    pub async fn prepare_purge(
        self: &Arc<Self>,
        settings: &Arc<GuildSettings>,
        request: PurgeRequest<'_>,
    ) -> Result<Result<Option<PreparedPurge>, Reply>, Failure> {
        let refuse = |key, variables| Ok(Err(settings.reply(key, variables)?));
        let Some(count) = request.count else {
            return Ok(Ok(None));
        };
        if count.fract() != 0.0 || !(1.0..=MOST).contains(&count) {
            return refuse("purge.punishment_invalid_count", object!({}));
        }
        let channel = match request.channel_id {
            Some(id) => self.discord.channel(settings.id, id).await.ok().flatten(),
            None => None,
        };
        let Some(channel) = channel.filter(|channel| channel.has_messages()) else {
            return refuse("purge.invalid_channel", object!({}));
        };

        let (executor, target_id) = (request.executor, request.target_id);
        let variables = || {
            let mut variables = member_variables("executor", &self.cache, settings.id, executor);
            variables.extend(object!({
                "channel_id": channel.id,
                "channel_mention": format!("<#{}>", channel.id),
                "user_id": target_id,
                "user_mention": format!("<@{target_id}>"),
                "purge_requested": count as u8,
                "purge_scanned": 0,
            }));
            variables
        };
        let may_purge = |member: &Member| {
            let cache = &self.cache;
            let permissions = cache.channel_permissions(settings.id, channel.id, member);
            permissions.is_some_and(|permissions| permissions.contains(PURGE_PERMISSIONS))
        };
        if !may_purge(executor) {
            return refuse("purge.permission_denied", variables());
        }
        let myself = self.myself(settings.id).await;
        if !myself.is_ok_and(|myself| may_purge(&myself)) {
            return refuse("purge.bot_permission_denied", variables());
        }

        Ok(Ok(Some(PreparedPurge {
            channel_id: channel.id,
            target_id,
            replied_id: request.replied_id,
            count: count as usize,
            executor: Arc::clone(executor),
        })))
    }
}

impl PreparedPurge {
    /// Whether it's only about the message that was replied to.
    pub(super) fn is_only_replied(&self) -> bool {
        self.replied_id.is_some() && self.count == 1
    }

    /// Deletes the messages, and gets the evidence for that.
    pub(super) async fn run(self, app: Arc<App>, settings: Arc<GuildSettings>) -> Vec<NewEvidence> {
        let purged = self.delete(&app, &settings).await;
        purged.unwrap_or_else(|failure| {
            let place = Place {
                channel_id: Some(self.channel_id),
                ..Place::server(settings.id)
            };
            app.report(&failure, "Purge messages with a punishment.", place);
            Vec::new()
        })
    }

    async fn delete(
        &self,
        app: &Arc<App>,
        settings: &Arc<GuildSettings>,
    ) -> Result<Vec<NewEvidence>, Failure> {
        let channel_id = self.channel_id;
        let (ids, messages) = app
            .latest_messages(
                settings,
                channel_id,
                self.target_id,
                self.replied_id,
                self.count,
            )
            .await?;
        let reason = purge_reason(&self.executor);
        let purge = Purge {
            channel_id,
            ids,
            messages,
            reason: &reason,
            actor_id: self.executor.id(),
        };
        let purged = app.purge(settings, purge).await?;
        let url = app
            .record_purge(settings, channel_id, &purged, PurgeCause::Punishment)
            .await;
        let url = url
            .unwrap_or_default()
            .filter(|_| settings.data.infractions.purge_evidence);
        let evidence = url.map(|url| NewEvidence {
            kind: EvidenceKind::Link,
            content: url,
        });
        Ok(evidence.into_iter().collect())
    }
}

/// Says who had messages deleted.
pub fn purge_reason(executor: &Member) -> String {
    let name = &executor.user.username;
    format!("Purge issued by @{name} ({})", executor.id())
}
