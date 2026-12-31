//! Logs of channels and threads.

use repaint_config::logging::ServerEvent;
use repaint_text::format_number;
use serde_json::json;
use twilight_model::channel::ChannelType;

use super::{
    Category, Subject,
    changes::{SHORT_LENGTH, Values, change_variables, describe, yes_or_no},
};
use crate::{
    app::App,
    cache::{Changed, channel::Channel},
    handling::Failure,
    ids::GuildId,
    text::shorten,
    variables::{iso, object},
};

/// What's logged when Repaint can't see a channel, for which Discord makes up a name and settings.
const HIDDEN_NAME: &str = "a channel Repaint can't see";
const HIDDEN_SETTINGS: &str = "Repaint couldn't see this channel, so its settings aren't known.";

impl App {
    pub async fn log_channel(
        &self,
        event: ServerEvent,
        guild_id: GuildId,
        changed: &Changed<Channel>,
    ) -> Result<(), Failure> {
        let is_deleted = event == ServerEvent::Delete;
        let (before, channel) = if is_deleted {
            (None, changed.before.as_deref())
        } else {
            (changed.before.as_deref(), changed.after.as_deref())
        };
        let Some(channel) = channel else {
            return Ok(());
        };
        let settings = self.settings.guild(guild_id).await?;
        let log = &settings.data.logging.channels;
        if log.destination.webhooks.is_empty() || !log.events.contains(&event) {
            return Ok(());
        }
        let subject = Subject {
            channel_id: Some(channel.id),
            parent_id: channel.parent_id,
            ..Subject::default()
        };
        if self.is_log_ignored(&settings, Category::Channels, subject) {
            return Ok(());
        }

        // Nothing can be compared with made-up settings, as when Repaint loses sight of a channel.
        // That it was created or deleted is still worth a log.
        let is_hidden = channel.is_hidden();
        let is_update = event == ServerEvent::Update;
        if is_update && (is_hidden || before.is_some_and(Channel::is_hidden)) {
            return Ok(());
        }
        let before = before.map(values);
        let now = values(channel);
        if is_update && before.as_ref().is_none_or(|before| *before == now) {
            return Ok(());
        }

        let mention = format!("<#{}>", channel.id);
        let name = channel.name.as_deref().unwrap_or("Unknown channel");
        let mut variables = object!({
            "target_name": if is_hidden { HIDDEN_NAME } else { name },
            "target_id": channel.id,
            "target_mention": mention,
            "channel_id": channel.id,
            "channel_mention": mention,
        });
        if is_update {
            variables.extend(change_variables(before.as_ref(), Some(&now)));
        } else {
            let text = if is_hidden {
                HIDDEN_SETTINGS.to_owned()
            } else {
                describe(Some(&now))
            };
            let side = if is_deleted { "before" } else { "after" };
            let short = shorten(&text, SHORT_LENGTH);
            variables.insert(format!("{side}_short"), short.into());
            variables.insert(side.to_owned(), text.into());
        }
        let event = match event {
            ServerEvent::Create => "channel_create",
            ServerEvent::Update => "channel_update",
            ServerEvent::Delete => "channel_delete",
        };
        self.send_event_log(&settings, Category::Channels, event, variables)
            .await;
        Ok(())
    }
}

/// Lists the settings that channels of its type have.
pub(super) fn values(channel: &Channel) -> Values {
    use ChannelType::{
        GuildAnnouncement, GuildCategory, GuildForum, GuildMedia, GuildStageVoice, GuildText,
        GuildVoice,
    };
    let kind = channel.kind;
    let is_thread = channel.is_thread();
    let is_forum = matches!(kind, GuildForum | GuildMedia);
    let is_voice = matches!(kind, GuildVoice | GuildStageVoice);
    let or_none = |text: Option<&str>| match text {
        Some(text) if !text.is_empty() => text.to_owned(),
        _ => "None".to_owned(),
    };
    let number = |value: Option<u32>| format_number(value.unwrap_or_default().into());

    let parent = channel.parent_id.map(|id| format!("<#{id}>"));
    let mut values = vec![
        ("Name", or_none(channel.name.as_deref())),
        ("Type", type_name(kind)),
        ("Parent channel", or_none(parent.as_deref())),
    ];
    if is_forum || matches!(kind, GuildText | GuildAnnouncement) {
        values.push(("Topic", or_none(channel.topic.as_deref())));
    }
    if !is_thread {
        values.push(("Age restricted", yes_or_no(channel.nsfw)));
    }
    if kind != GuildCategory {
        let slowmode = number(channel.rate_limit_per_user);
        values.push(("Slowmode (seconds)", slowmode));
    }
    if is_voice {
        values.push(("Bitrate", number(channel.bitrate)));
        values.push(("User limit", number(channel.user_limit)));
    }
    if !is_thread {
        let overwrites = channel.permission_overwrites.iter();
        let overwrites: Vec<_> = overwrites
            .map(|overwrite| {
                let (allow, deny) = (overwrite.allow.bits(), overwrite.deny.bits());
                let own = json!({
                    "id": overwrite.id,
                    "type": overwrite.kind,
                    "allow": allow.to_string(),
                    "deny": deny.to_string(),
                });
                json!([overwrite.id, own])
            })
            .collect();
        values.push(("Permission overwrites", json!(overwrites).to_string()));
    }
    if let Some(thread) = channel.thread_metadata.as_deref().filter(|_| is_thread) {
        let time = |text: &str| text.parse::<jiff::Timestamp>().ok().map(iso);
        let created = thread.create_timestamp.as_deref();
        let settings = json!({
            "archived": thread.archived,
            "archiveTimestamp": thread.archive_timestamp,
            "archivedAt": time(&thread.archive_timestamp),
            "autoArchiveDuration": thread.auto_archive_duration,
            "createTimestamp": created,
            "createdAt": created.and_then(time),
            "invitable": thread.invitable,
            "locked": thread.locked,
        });
        values.push(("Thread settings", settings.to_string()));
    }
    if is_forum {
        let tags: Vec<_> = channel
            .available_tags
            .iter()
            .map(|tag| {
                let name = tag.emoji_name.as_deref();
                let emoji = match tag.emoji_id {
                    Some(id) => Some(format!("<:{}:{id}>", name.unwrap_or("_"))),
                    None => name.map(str::to_owned),
                };
                json!({
                    "id": tag.id,
                    "name": tag.name,
                    "moderated": tag.moderated,
                    "emojiId": tag.emoji_id,
                    "emojiName": name,
                    "emoji": emoji,
                })
            })
            .collect();
        values.push(("Tags", json!(tags).to_string()));
        let reaction = channel.default_reaction_emoji.as_ref();
        let reaction = reaction
            .map(|emoji| json!({ "id": emoji.emoji_id, "name": emoji.emoji_name }).to_string());
        values.push(("Default reaction", or_none(reaction.as_deref())));
    }
    values
}

fn type_name(kind: ChannelType) -> String {
    let name = match kind {
        ChannelType::GuildText => "Guild Text",
        ChannelType::GuildVoice => "Guild Voice",
        ChannelType::GuildCategory => "Guild Category",
        ChannelType::GuildAnnouncement => "Guild News",
        ChannelType::GuildStageVoice => "Guild Stage Voice",
        ChannelType::GuildForum => "Guild Forum",
        ChannelType::GuildMedia => "Guild Media",
        ChannelType::GuildDirectory => "Guild Directory",
        ChannelType::AnnouncementThread => "Guild News Thread",
        ChannelType::PublicThread => "Guild Public Thread",
        ChannelType::PrivateThread => "Guild Private Thread",
        _ => return u8::from(kind).to_string(),
    };
    name.to_owned()
}
