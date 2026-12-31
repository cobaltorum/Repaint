use std::sync::LazyLock;

use regex_automata::meta::Regex;
use repaint_text::trim;

use crate::{
    cache::{Cache, guild::Emoji},
    ids::GuildId,
};

/// One emoji: a flag, a keycap, or a picture with its skin tones and whatever it's joined to.
static EMOJI: LazyLock<Regex> = LazyLock::new(|| {
    const PICTURE: &str = r"\p{Extended_Pictographic}(?:\x{FE0F}|\x{FE0E})?(?:\p{Emoji_Modifier})?";
    let pattern = format!(
        r"^(?:\p{{Regional_Indicator}}{{2}}|[#*0-9]\x{{FE0F}}?\x{{20E3}}|{PICTURE}(?:\x{{200D}}{PICTURE})*)$"
    );
    Regex::new(&pattern).expect("the pattern is written here")
});

/// An emoji that people react with.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Reaction {
    /// A server's own emoji has an ID, and the others are themselves.
    pub id: String,
    /// How messages show it.
    pub shown: String,
}

/// Writes a server's own emoji the way messages show it.
fn show(emoji: &Emoji) -> String {
    let start = if emoji.animated { "a" } else { "" };
    let name = emoji.name.as_deref().unwrap_or("_");
    format!("<{start}:{name}:{}>", emoji.id)
}

fn find(cache: &Cache, guild_id: GuildId, id: &str) -> Option<String> {
    let guild = cache.guild(guild_id)?;
    let mut emojis = guild.emojis.iter();
    emojis.find(|emoji| id.parse() == Ok(emoji.id)).map(show)
}

/// Reads the ID from an emoji such as `<:paint:123456789012345678>`.
fn custom_id(text: &str) -> Option<&str> {
    let inner = text.strip_prefix('<')?.strip_suffix('>')?;
    let inner = inner.strip_prefix('a').unwrap_or(inner);
    let (name, id) = inner.strip_prefix(':')?.split_once(':')?;
    let is_name = !name.is_empty()
        && name
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_');
    (is_name && is_id(id)).then_some(id)
}

fn is_id(text: &str) -> bool {
    (17..=20).contains(&text.len()) && text.bytes().all(|byte| byte.is_ascii_digit())
}

impl Reaction {
    /// Reads an emoji that someone typed. Of servers' own, only this one's work.
    pub fn read(cache: &Cache, guild_id: GuildId, text: &str) -> Option<Self> {
        let text = trim(text);
        if let Some(id) = custom_id(text) {
            return Some(Self {
                id: id.to_owned(),
                shown: find(cache, guild_id, id)?,
            });
        }
        EMOJI.is_match(text).then(|| Self {
            id: text.to_owned(),
            shown: text.to_owned(),
        })
    }

    /// Writes a saved emoji the way messages show it. The server may have deleted its own since.
    pub fn show(cache: &Cache, guild_id: GuildId, id: &str) -> String {
        if !is_id(id) {
            return id.to_owned();
        }
        find(cache, guild_id, id).unwrap_or_else(|| format!("Unknown emoji (`{id}`)"))
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn reads_one_emoji() {
        let cache = Cache::new();
        let (guild_id, id) = ("1".parse().unwrap(), "123456789012345678");
        let guild = json!({
            "id": "1", "name": "Paints", "owner_id": "5", "roles": [], "channels": [],
            "members": [], "emojis": [{ "id": id, "name": "paint", "animated": true }],
        });
        cache.apply("GUILD_CREATE", &guild.to_string()).unwrap();
        let read = |text: &str| Reaction::read(&cache, guild_id, text).map(|read| read.shown);
        for text in ["🔇", "🧹", "👍🏽", "👩‍🚀", "❤️", "🇩🇪", "1️⃣"] {
            assert_eq!(read(text).as_deref(), Some(text));
        }
        for text in ["", "a", "1", "🔇🔇", "🔇 a", "<:paint:223456789012345678>"] {
            assert_eq!(read(text), None, "{text}");
        }
        let shown = format!("<a:paint:{id}>");
        assert_eq!(read(&format!(" <:old_name:{id}> ")), Some(shown.clone()));
        assert_eq!(Reaction::show(&cache, guild_id, id), shown);
    }
}
