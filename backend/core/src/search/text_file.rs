//! Writes messages as text.

use std::collections::{BTreeSet, HashMap};

use tokio::time::{Duration, Instant, timeout_at};

use crate::{
    app::App,
    ids::{GuildId, MessageId, UserId},
    messages::Message,
};

/// The most authors Discord is asked about, and for how long.
const MAX_FETCHED: usize = 25;
const FETCH_TIMEOUT: Duration = Duration::from_secs(5);

type Names = HashMap<UserId, String>;

/// Describes what a message says and comes with.
pub fn content(message: &Message) -> String {
    let text = message.content.iter().filter(|text| !text.is_empty());
    let mut parts: Vec<_> = text.cloned().collect();
    let urls = message.attachment_urls.iter();
    parts.extend(urls.map(|url| format!("[Attachment: {url}]")));
    match message.embeds.len() {
        0 => {}
        1 => parts.push("[1 embed]".to_owned()),
        count => parts.push(format!("[{count} embeds]")),
    }
    if message.sticker_id.is_some() {
        parts.push("[Sticker]".to_owned());
    }
    if parts.is_empty() {
        return "(no content)".to_owned();
    }
    parts.join(" ")
}

fn line(message: &Message, names: &Names, indent: &str) -> String {
    let date = message.created_at.strftime("%d/%m/%y, %H:%M:%S");
    let deleted = if message.is_deleted { " [deleted]" } else { "" };
    let author = names.get(&message.author_id).cloned();
    let author = author.unwrap_or_else(|| message.author_id.to_string());
    let content = content(message).replace("\r\n", "\n");
    let content = content.replace('\n', &format!("\n{indent}    "));
    format!("[{date}]{deleted} @{author} - {content}")
}

fn entry(message: &Message, replied: &HashMap<MessageId, Message>, names: &Names) -> String {
    let Some(id) = message.reference_id else {
        return line(message, names, "");
    };
    let original = replied.get(&id);
    let original = original.map_or_else(
        || "(original message not stored)".to_owned(),
        |message| line(message, names, ""),
    );
    let reply = line(message, names, "     ");
    format!("REFERENCE: {original}\n └──{reply}")
}

impl App {
    /// Writes messages by channel, those with the newest message first.
    pub(super) async fn search_file(
        &self,
        guild_id: GuildId,
        messages: &[Message],
        replied: &HashMap<MessageId, Message>,
    ) -> String {
        let names = self.author_names(messages, replied).await;
        let mut channels: Vec<(_, Vec<_>)> = Vec::new();
        for message in messages {
            let id = message.channel_id;
            match channels.iter_mut().find(|(known, _)| *known == id) {
                Some((_, messages)) => messages.push(message),
                None => channels.push((id, vec![message])),
            }
        }
        let sections = channels.into_iter().map(|(id, messages)| {
            let channel = self.cache.channel(guild_id, id);
            let channel = channel.filter(|channel| !channel.is_hidden());
            let name = channel.and_then(|channel| channel.name.as_deref().map(str::to_owned));
            let name = name.filter(|name| !name.is_empty());
            let name = name.map_or("Unknown channel".to_owned(), |name| format!("#{name}"));
            let count = messages.len();
            let unit = if count == 1 { "message" } else { "messages" };
            let heading = format!("{name} ({id}) - {count} {unit}");
            let line = "=".repeat(repaint_text::length(&heading));
            let entries: Vec<_> = messages
                .iter()
                .map(|message| entry(message, replied, &names))
                .collect();
            format!("{heading}\n{line}\n\n{}", entries.join("\n\n"))
        });
        let sections: Vec<_> = sections.collect();
        format!("{}\n", sections.join("\n\n\n"))
    }

    async fn author_names(
        &self,
        messages: &[Message],
        replied: &HashMap<MessageId, Message>,
    ) -> Names {
        let authors: BTreeSet<_> = messages
            .iter()
            .chain(replied.values())
            .map(|message| message.author_id)
            .collect();
        let until = Instant::now() + FETCH_TIMEOUT;
        let (mut names, mut fetched) = (Names::new(), 0);
        for id in authors {
            let mut user = self.cache.user(id);
            if user.is_none() && fetched < MAX_FETCHED {
                fetched += 1;
                let found = timeout_at(until, self.discord.user(id)).await;
                user = found.ok().and_then(Result::ok).flatten();
            }
            if let Some(user) = user {
                names.insert(id, user.username.to_string());
            }
        }
        names
    }
}

#[cfg(test)]
mod tests {
    use jiff::Timestamp;

    use super::*;

    #[test]
    fn writes_replies_below_what_they_answer() {
        let message = |id: u64, content: &str, reference: Option<u64>| Message {
            id: MessageId::new(id),
            guild_id: GuildId::new(1),
            author_id: UserId::new(7),
            is_by_bot: false,
            channel_id: crate::ids::ChannelId::new(3),
            sticker_id: None,
            created_at: Timestamp::UNIX_EPOCH,
            reference_id: reference.map(MessageId::new),
            attachment_urls: Vec::new(),
            embeds: Vec::new(),
            components: Vec::new(),
            content: Some(content.to_owned()),
            is_deleted: id == 1,
        };
        let names = Names::from([(UserId::new(7), "ada".to_owned())]);
        let original = message(1, "Red\nor blue?", None);
        let replied = HashMap::from([(original.id, original)]);
        assert_eq!(
            entry(&message(2, "Blue\r\nof course", Some(1)), &replied, &names),
            "REFERENCE: [01/01/70, 00:00:00] [deleted] @ada - Red\n    or blue?\n \
             └──[01/01/70, 00:00:00] @ada - Blue\n         of course"
        );
        let lost = entry(&message(2, "", Some(5)), &replied, &names);
        assert!(lost.starts_with("REFERENCE: (original message not stored)\n"));
        assert!(lost.ends_with("(no content)"));
    }
}
