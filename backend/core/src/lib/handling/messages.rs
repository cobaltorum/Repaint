use std::{borrow::Cow, collections::HashSet, iter, sync::Arc, time::Duration};

use repaint_responses::{Object, Rendered};
use repaint_service::protocol::messages::message_text;
use repaint_text::{is_whitespace, trim};
use serde::Deserialize;
use serde_json::json;
use twilight_model::{
    guild::Permissions,
    id::{
        Id,
        marker::{StickerMarker, WebhookMarker},
    },
    util::Timestamp,
};

use super::{
    AnyCommand, ChannelRefusal, Command, Failure, Place, Reply, interactions::report_follow_up,
    registration::RUNNING,
};
use crate::{
    app::App,
    arguments::Arguments,
    commands,
    lib::{
        cache::{Channel, Member, MemberPatch, User, or_default},
        discord::{Attachment, ReceivedMessage},
        logging::message_url,
        settings::GuildSettings,
        utils::{ChannelId, GuildId, MessageId, RoleId, UserId, created_at},
        variables::{member_variables, time},
    },
};

/// A message someone just sent in a server.
#[derive(Clone, Debug)]
pub struct IncomingMessage {
    pub id: MessageId,
    pub guild_id: GuildId,
    pub channel_id: ChannelId,
    pub author: Arc<User>,
    /// None for webhooks.
    pub member: Option<Arc<Member>>,
    pub content: Box<str>,
    pub attachments: Vec<Attachment>,
    /// The message it replies to, in the same channel.
    pub replied: Option<Box<ReceivedMessage>>,
    /// Set when a webhook sent it.
    pub webhook_id: Option<Id<WebhookMarker>>,
    pub mention_everyone: bool,
    /// When its author last edited it, in milliseconds since 1970. Discord also changes messages
    /// by itself, such as to add an embed.
    pub edited_at: Option<i64>,
    pub embeds: Vec<Embed>,
    stickers: Vec<Sticker>,
    reference: Option<Reference>,
    kind: u8,
    mentions: Vec<Mentioned>,
    mentioned_roles: Vec<RoleId>,
    /// What it forwards, which shows like its own content.
    forwarded: Vec<Forwarded>,
}

/// What's read of an embed.
#[derive(Clone, Debug, Default, Deserialize)]
pub struct Embed {
    title: Option<Box<str>>,
    description: Option<Box<str>>,
    #[serde(default, deserialize_with = "or_default")]
    fields: Vec<EmbedField>,
    footer: Option<EmbedFooter>,
    pub image: Option<EmbedMedia>,
    pub thumbnail: Option<EmbedMedia>,
    pub video: Option<EmbedMedia>,
}

#[derive(Clone, Debug, Deserialize)]
struct EmbedField {
    #[serde(default)]
    name: Box<str>,
    #[serde(default)]
    value: Box<str>,
}

#[derive(Clone, Debug, Deserialize)]
struct EmbedFooter {
    #[serde(default)]
    text: Box<str>,
}

#[derive(Clone, Debug, Deserialize)]
pub struct EmbedMedia {
    pub url: Option<Box<str>>,
    /// Discord's own copy.
    pub proxy_url: Option<Box<str>>,
}

#[derive(Clone, Copy, Debug, Deserialize)]
pub struct Sticker {
    pub id: Id<StickerMarker>,
    pub format_type: u8,
}

#[derive(Clone, Copy, Debug, Deserialize)]
struct Reference {
    #[serde(rename = "type", default)]
    kind: u8,
    message_id: Option<MessageId>,
}

#[derive(Clone, Copy, Debug, Deserialize)]
struct Mentioned {
    id: UserId,
}

#[derive(Clone, Debug, Deserialize)]
struct Forwarded {
    message: ForwardedMessage,
}

#[derive(Clone, Debug, Deserialize)]
struct ForwardedMessage {
    #[serde(default, deserialize_with = "or_default")]
    content: Box<str>,
    #[serde(default, deserialize_with = "or_default")]
    attachments: Vec<Attachment>,
    #[serde(default, deserialize_with = "or_default")]
    embeds: Vec<Embed>,
    #[serde(default, deserialize_with = "or_default")]
    sticker_items: Vec<Sticker>,
    #[serde(default, deserialize_with = "or_default")]
    mentions: Vec<Mentioned>,
    #[serde(default, deserialize_with = "or_default")]
    mention_roles: Vec<RoleId>,
}

#[derive(Deserialize)]
struct Payload {
    id: MessageId,
    guild_id: Option<GuildId>,
    channel_id: ChannelId,
    author: User,
    member: Option<MemberPatch>,
    #[serde(default)]
    content: Box<str>,
    #[serde(default)]
    attachments: Vec<Attachment>,
    /// Forwards leave it out.
    referenced_message: Option<Box<ReceivedMessage>>,
    #[serde(rename = "type", default)]
    kind: u8,
    webhook_id: Option<Id<WebhookMarker>>,
    edited_timestamp: Option<Timestamp>,
    message_reference: Option<Reference>,
    #[serde(default)]
    mention_everyone: bool,
    #[serde(default, deserialize_with = "or_default")]
    embeds: Vec<Embed>,
    #[serde(default, deserialize_with = "or_default")]
    sticker_items: Vec<Sticker>,
    #[serde(default, deserialize_with = "or_default")]
    mentions: Vec<Mentioned>,
    #[serde(default, deserialize_with = "or_default")]
    mention_roles: Vec<RoleId>,
    #[serde(default, deserialize_with = "or_default")]
    message_snapshots: Vec<Forwarded>,
}

impl IncomingMessage {
    /// Reads what Discord sent, or none when it's not in a server.
    pub fn read(data: &str) -> Result<Option<Self>, serde_json::Error> {
        let payload: Payload = serde_json::from_str(data)?;
        let Some(guild_id) = payload.guild_id else {
            return Ok(None);
        };

        let author = Arc::new(payload.author);
        let member = payload.member;
        let member = member.map(|member| Arc::new(member.apply(None, Arc::clone(&author))));

        Ok(Some(Self {
            id: payload.id,
            guild_id,
            channel_id: payload.channel_id,
            author,
            member,
            content: payload.content,
            attachments: payload.attachments,
            webhook_id: payload.webhook_id,
            mention_everyone: payload.mention_everyone,
            edited_at: payload.edited_timestamp.map(|at| time(at).as_millisecond()),
            embeds: payload.embeds,
            stickers: payload.sticker_items,
            reference: payload.message_reference,
            kind: payload.kind,
            mentions: payload.mentions,
            mentioned_roles: payload.mention_roles,
            forwarded: payload.message_snapshots,
            replied: payload
                .referenced_message
                .filter(|replied| replied.channel_id == payload.channel_id),
        }))
    }

    /// Whether someone wrote it, or replied with it. The rest are Discord's own.
    pub fn is_ordinary(&self) -> bool {
        matches!(self.kind, 0 | 19)
    }

    pub fn url(&self) -> String {
        message_url(self.guild_id, self.channel_id, self.id)
    }

    /// Gets its text, with that of what it forwards on lines of their own.
    pub fn full_text(&self) -> Cow<'_, str> {
        if self.forwarded.is_empty() {
            return Cow::Borrowed(&self.content);
        }

        let forwarded = self.forwarded.iter();
        let forwarded = forwarded.map(|forwarded| &*forwarded.message.content);
        let texts: Vec<_> = iter::once(&*self.content)
            .chain(forwarded)
            .filter(|text| !text.is_empty())
            .collect();

        Cow::Owned(texts.join("\n"))
    }

    /// Gets what scans read: its text and what it forwards, trimmed. None when it has none.
    pub fn scan_text(&self) -> Option<String> {
        let forwarded = self.forwarded.iter();
        let forwarded = forwarded.map(|forwarded| &*forwarded.message.content);
        let texts: Vec<_> = iter::once(&*self.content)
            .chain(forwarded)
            .map(trim)
            .filter(|text| !text.is_empty())
            .collect();
        (!texts.is_empty()).then(|| texts.join("\n"))
    }

    /// Gets who it mentions itself, apart from what it forwards.
    pub fn own_mentions(&self) -> impl Iterator<Item = UserId> {
        self.mentions.iter().map(|user| user.id)
    }

    pub fn own_mentioned_roles(&self) -> &[RoleId] {
        &self.mentioned_roles
    }

    /// Gets who it mentions, once each.
    pub fn mentions(&self) -> HashSet<UserId> {
        let forwarded = self.forwarded.iter();
        let forwarded = forwarded.flat_map(|forwarded| &forwarded.message.mentions);
        let mentions = self.mentions.iter().chain(forwarded);
        mentions.map(|user| user.id).collect()
    }

    /// Gets the roles it mentions, once each.
    pub fn mentioned_roles(&self) -> HashSet<RoleId> {
        let forwarded = self.forwarded.iter();
        let forwarded = forwarded.flat_map(|forwarded| &forwarded.message.mention_roles);
        self.mentioned_roles
            .iter()
            .chain(forwarded)
            .copied()
            .collect()
    }

    /// Gets its files, then those of what it forwards.
    pub fn all_attachments(&self) -> impl Iterator<Item = &Attachment> {
        let forwarded = self.forwarded.iter();
        let forwarded = forwarded.flat_map(|forwarded| &forwarded.message.attachments);
        self.attachments.iter().chain(forwarded)
    }

    /// Gets its text the way it's shown and stored, where forwarded text is labelled.
    pub fn labelled_text(&self) -> Option<String> {
        let forwarded = self.forwarded.iter();
        let forwarded = forwarded.map(|forwarded| &*forwarded.message.content);
        message_text(Some(&self.content), forwarded)
    }

    pub fn embed_count(&self) -> usize {
        let forwarded = self.forwarded.iter();
        let forwarded = forwarded.map(|forwarded| forwarded.message.embeds.len());
        self.embeds.len() + forwarded.sum::<usize>()
    }

    /// Gets its embeds, then those of what it forwards.
    pub fn all_embeds(&self) -> impl Iterator<Item = &Embed> {
        let forwarded = self.forwarded.iter();
        let forwarded = forwarded.flat_map(|forwarded| &forwarded.message.embeds);
        self.embeds.iter().chain(forwarded)
    }

    pub fn all_stickers(&self) -> impl Iterator<Item = Sticker> {
        let forwarded = self.forwarded.iter();
        let forwarded = forwarded.flat_map(|forwarded| &forwarded.message.sticker_items);
        self.stickers.iter().chain(forwarded).copied()
    }

    /// Gets its text with what its embeds say, each part on a line of its own.
    pub fn text_with_embeds(&self) -> String {
        let mut parts = vec![self.content.to_string()];
        for embed in &self.embeds {
            let texts = [&embed.title, &embed.description].into_iter().flatten();
            parts.extend(texts.map(ToString::to_string));
            let fields = embed.fields.iter();
            parts.extend(fields.map(|field| format!("{}: {}", field.name, field.value)));
            parts.extend(embed.footer.iter().map(|footer| footer.text.to_string()));
        }

        parts.retain(|part| !part.is_empty());

        parts.join("\n")
    }

    /// Gets the message it replies to or forwards.
    pub fn reference_id(&self) -> Option<MessageId> {
        self.reference?.message_id
    }

    /// Gets the message it replies to. A forward points at the one it copies instead.
    pub fn reply_to(&self) -> Option<MessageId> {
        let reference = self.reference.filter(|reference| reference.kind == 0)?;
        reference.message_id
    }

    /// Counts who it mentions itself, apart from what it forwards: members and roles, once each.
    pub fn own_mention_count(&self) -> usize {
        let users: HashSet<_> = self.mentions.iter().map(|user| user.id).collect();
        let roles: HashSet<_> = self.mentioned_roles.iter().collect();
        users.len() + roles.len()
    }

    /// Gets when it was sent, in milliseconds since 1970.
    pub fn sent_at(&self) -> i64 {
        created_at(self.id)
    }
}

/// What Repaint needs in a channel to answer there.
const NEEDED: Permissions = Permissions::SEND_MESSAGES.union(Permissions::EMBED_LINKS);

/// Runs the command a message is, if it's one, and answers it.
pub async fn run_message(
    app: &Arc<App>,
    message: &IncomingMessage,
    settings: &Arc<GuildSettings>,
) -> Result<(), Failure> {
    let (Some(channel), Some(me)) = (
        app.cache.channel(message.guild_id, message.channel_id),
        app.cache.me(),
    ) else {
        return Ok(());
    };
    let Some(content) = after_prefix(&message.content, settings, me.user.id) else {
        return Ok(());
    };

    // A line break counts too: a mass punishment's list can start on the next line.
    let content = trim(content);
    if app.developers.contains(&message.author.id)
        && let Some(command) = find_developer_command(content)
    {
        run_for_developer(app, message, command, content, settings).await;
        return Ok(());
    }

    let (name, parameters) = content.split_once(is_whitespace).unwrap_or((content, ""));
    let Some(command) = settings.find_typed(name) else {
        return Ok(());
    };

    // Nothing is said when it's off, since the message may be for another bot with the same
    // prefix.
    let name = command.name();
    let Some(member) = message.member.as_ref() else {
        return Ok(());
    };
    if !command.can_be_typed() || !settings.data.is_command_on(name) {
        return Ok(());
    }

    if !can_answer(app, message.guild_id, channel.id, me.user.id).await {
        return Ok(());
    }

    let refusal = find_refusal(app, settings, member, &channel, &command).await?;
    let mut is_input_deleted = false;
    let reply = if let Some(key) = refusal {
        let mut variables = member_variables("executor", &app.cache, settings.id, member);
        variables.insert("command_name".to_owned(), name.into());

        if key != "command.permission_denied" {
            variables.insert("channel_id".to_owned(), channel.id.to_string().into());
            variables.insert("channel_name".to_owned(), json!(channel.name));
            variables.insert(
                "channel_mention".to_owned(),
                json!(format!("<#{}>", channel.id)),
            );
        }

        settings.reply(key, variables)?
    } else {
        if let Some(after) = settings.delete_input_after(name) {
            is_input_deleted = true;
            if after <= 0 {
                let _ = app
                    .discord
                    .delete_message(channel.id, message.id, None)
                    .await;
            } else {
                delete_later(app, channel.id, message.id, after);
            }
        }

        run_command(app, message, &command, trim(parameters), settings).await
    };

    // A reply to a message that's about to go would show that the original was deleted.
    let answer = |body: Object| {
        if is_input_deleted {
            body
        } else {
            in_reply(message, body)
        }
    };

    match reply.message {
        None => return Ok(()),
        Some(Rendered::Ready { body, .. }) => {
            let discord = &app.discord;
            let body = answer(body);
            let sent = discord
                .create_message(channel.id, &body, &reply.files)
                .await?;
            if let Some(after) = settings.delete_reply_after(name, reply.kind) {
                delete_later(app, sent.channel_id, sent.id, after);
            }
        }
        Some(_) => {}
    }

    if let Some(follow_up) = reply.follow_up {
        let sent = async {
            if let Some(Rendered::Ready { body, .. }) = follow_up.await? {
                let discord = &app.discord;
                discord
                    .create_message(channel.id, &answer(body), &[])
                    .await?;
            }
            Ok(())
        };

        if let Err(failure) = sent.await {
            report_follow_up(app, &failure, settings);
        }
    }

    Ok(())
}

/// Whether Repaint can see a channel and write in it.
async fn can_answer(app: &App, guild_id: GuildId, channel_id: ChannelId, own_id: UserId) -> bool {
    let myself = app.discord.member(guild_id, own_id).await;
    myself.ok().flatten().is_some_and(|myself| {
        let permissions = app.cache.channel_permissions(guild_id, channel_id, &myself);
        permissions.is_some_and(|permissions| permissions.contains(NEEDED))
    })
}

/// Finds the message that says why someone can't use a command in a channel, if they can't.
async fn find_refusal(
    app: &App,
    settings: &GuildSettings,
    member: &Member,
    channel: &Channel,
    command: &AnyCommand,
) -> Result<Option<&'static str>, Failure> {
    if !app.may_use(settings, member, command).await? {
        return Ok(Some("command.permission_denied"));
    }

    let refusal = app.refusal_in(settings, member, channel, command).await?;

    Ok(refusal.map(|refusal| match refusal {
        ChannelRefusal::Server => "command.server_permission_denied",
        ChannelRefusal::Channel => "command.channel_permission_denied",
        ChannelRefusal::OneCommand => "command.disabled_in_channel",
        ChannelRefusal::AllCommands => "command.all_disabled_in_channel",
    }))
}

/// Runs a typed command, and explains it when that fails.
async fn run_command(
    app: &Arc<App>,
    message: &IncomingMessage,
    command: &AnyCommand,
    parameters: &str,
    settings: &Arc<GuildSettings>,
) -> Reply {
    let run = async {
        match command {
            AnyCommand::BuiltIn(command) => {
                let Some(run) = command.on_message else {
                    return Ok(Reply::none());
                };
                let arguments = Arguments::new(settings.id, parameters, command.flags);
                run(app, message, arguments, settings).await
            }
            AnyCommand::Custom(command) => {
                let done = command.run_typed(app, message, parameters, settings);
                done.await.map(|()| Reply::none())
            }
        }
    };

    RUNNING
        .scope((command.clone(), true), run)
        .await
        .unwrap_or_else(|failure| explain(app, message, command.name(), &failure))
}

fn in_reply(message: &IncomingMessage, mut body: Object) -> Object {
    let reference = json!({ "message_id": message.id, "fail_if_not_exists": false });
    body.insert("message_reference".to_owned(), reference);
    body
}

/// Writes down that a command failed, and says so to whoever used it.
fn explain(app: &App, message: &IncomingMessage, command: &str, failure: &Failure) -> Reply {
    let place = Place {
        guild_id: Some(message.guild_id),
        channel_id: Some(message.channel_id),
        command: Some(command),
        ..Place::default()
    };
    let operation = "An error occurred while executing a command from a message.";
    app.report(failure, operation, place).reply("command")
}

fn find_developer_command(content: &str) -> Option<&'static Command> {
    let name = content.split(' ').next()?.to_lowercase();
    let mut commands = commands::DEVELOPER.iter();
    commands
        .find(|(known, _)| *known == name)
        .map(|(_, command)| *command)
}

/// Runs a command for developers, whatever the server's settings say about commands.
async fn run_for_developer(
    app: &Arc<App>,
    message: &IncomingMessage,
    command: &Command,
    content: &str,
    settings: &Arc<GuildSettings>,
) {
    let Some(run) = command.on_message else {
        return;
    };

    let parameters = content.split_once(' ').map_or("", |(_, rest)| trim(rest));
    let arguments = Arguments::new(settings.id, parameters, command.flags);
    let reply = run(app, message, arguments, settings)
        .await
        .unwrap_or_else(|failure| explain(app, message, command.name, &failure));

    if let Some(Rendered::Ready { body, .. }) = reply.message {
        let body = in_reply(message, body);
        // They may have run it where Repaint can't write.
        let _ = app
            .discord
            .create_message(message.channel_id, &body, &reply.files)
            .await;
    }
}

/// Takes the prefix off a message, or gets none when it doesn't start with one.
fn after_prefix<'a>(content: &'a str, settings: &GuildSettings, me: UserId) -> Option<&'a str> {
    let commands = &settings.data.commands;
    if !commands.disable_mention_prefix {
        let mentions = [format!("<@{me}>"), format!("<@!{me}>")];
        let rest = mentions
            .iter()
            .find_map(|mention| content.strip_prefix(mention.as_str()));
        if let Some(rest) = rest.filter(|rest| rest.is_empty() || rest.starts_with(is_whitespace)) {
            return Some(rest);
        }
    }

    let matching = commands
        .prefixes
        .iter()
        .filter(|prefix| content.starts_with(prefix.as_str()));
    let longest = matching.max_by_key(|prefix| prefix.len())?;

    Some(&content[longest.len()..])
}

pub(super) fn delete_later(app: &Arc<App>, channel_id: ChannelId, id: MessageId, after: i64) {
    let app = Arc::clone(app);
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(after.max(0) as u64)).await;
        let _ = app.discord.delete_message(channel_id, id, None).await;
    });
}
