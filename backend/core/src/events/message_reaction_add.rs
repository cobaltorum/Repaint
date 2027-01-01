use std::sync::Arc;

use serde::Deserialize;
use twilight_model::id::{Id, marker::EmojiMarker};

use super::read;
use crate::{
    app::App,
    lib::{
        cache::MemberPatch,
        handling::{Failure, Place},
        quick_actions::{Reacted, Reaction},
        utils::{ChannelId, GuildId, MessageId, UserId},
    },
};

#[derive(Deserialize)]
struct Payload {
    guild_id: Option<GuildId>,
    channel_id: ChannelId,
    message_id: MessageId,
    message_author_id: Option<UserId>,
    user_id: UserId,
    member: Option<MemberPatch>,
    emoji: Emoji,
}

#[derive(Deserialize)]
struct Emoji {
    id: Option<Id<EmojiMarker>>,
    /// None when a server's own emoji was deleted.
    name: Option<String>,
    #[serde(default)]
    animated: bool,
}

pub async fn handle(app: &Arc<App>, data: &str) -> Result<(), Failure> {
    let payload: Payload = read(data)?;
    let Some(guild_id) = payload.guild_id else {
        return Ok(());
    };

    let emoji = payload.emoji;
    let reaction = match (emoji.id, emoji.name) {
        (Some(id), name) => {
            let start = if emoji.animated { "a" } else { "" };
            Reaction {
                id: id.to_string(),
                shown: format!("<{start}:{}:{id}>", name.as_deref().unwrap_or("_")),
            }
        }
        (None, Some(name)) => Reaction {
            id: name.clone(),
            shown: name,
        },
        (None, None) => return Ok(()),
    };

    let member = payload.member.and_then(|mut member| {
        let user = member.user.take()?;
        Some(Arc::new(member.apply(None, Arc::new(user))))
    });
    let reacted = Reacted {
        guild_id,
        channel_id: payload.channel_id,
        message_id: payload.message_id,
        author_id: payload.message_author_id,
        user_id: payload.user_id,
        member,
        reaction,
    };

    if let Err(failure) = app.run_quick_actions(reacted).await {
        let place = Place {
            channel_id: Some(payload.channel_id),
            ..Place::server(guild_id)
        };
        let operation = "Failed to process a message reaction for quick actions.";
        app.report(&failure, operation, place);
    }

    Ok(())
}
