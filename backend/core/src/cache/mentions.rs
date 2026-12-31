use super::Cache;
use crate::ids::GuildId;

impl Cache {
    /// Writes a message's text so it stays readable where its mentions wouldn't work, and pings
    /// nobody: with names instead of mentions, and with emoji as plain text.
    pub fn with_names(&self, guild_id: GuildId, text: &str) -> String {
        let mut written = String::with_capacity(text.len());
        let mut rest = text;
        while let Some(start) = rest.find('<') {
            written.push_str(&rest[..start]);
            rest = &rest[start..];
            match self.name_of(guild_id, rest) {
                Some((name, length)) => {
                    written.push_str(&name);
                    rest = &rest[length..];
                }
                None => {
                    written.push('<');
                    rest = &rest[1..];
                }
            }
        }
        written.push_str(rest);
        written
    }

    /// Reads the mention that text starts with, and gets what to write instead and how long it is.
    fn name_of(&self, guild_id: GuildId, text: &str) -> Option<(String, usize)> {
        let inner = text.strip_prefix('<')?;
        let ended = |rest: &str| Some(text.len() - rest.len());

        let (is_animated, emoji) = match inner.strip_prefix('a') {
            Some(inner) => (true, inner),
            None => (false, inner),
        };
        if let Some(emoji) = emoji.strip_prefix(':') {
            let (name, rest) = emoji.split_once(':')?;
            let (id, rest) = read_id(rest)?;
            let is_name = !name.is_empty() && !name.contains(['\n', '\r']);
            let animated = if is_animated { "a" } else { "" };
            let name = is_name.then(|| format!("<{animated}\\:{name}\\:{id}>"))?;
            return Some((name, ended(rest)?));
        }
        if let Some(command) = inner.strip_prefix('/') {
            let (name, rest) = command.split_once(':')?;
            let (_, rest) = read_id(rest)?;
            let is_name = !name.is_empty()
                && name
                    .chars()
                    .all(|letter| letter.is_alphanumeric() || "-_ ".contains(letter));
            return Some((is_name.then(|| format!("/{name}"))?, ended(rest)?));
        }
        if let Some(role) = inner.strip_prefix("@&") {
            let (id, rest) = read_id(role)?;
            let role = self.role(guild_id, id.parse().ok()?);
            return Some((format!("@{}", role?.name), ended(rest)?));
        }
        if let Some(user) = inner.strip_prefix('@') {
            let (id, rest) = read_id(user.strip_prefix('!').unwrap_or(user))?;
            let user_id = id.parse().ok()?;
            let name = match self.member(guild_id, user_id) {
                Some(member) => Some(member.display_name().to_owned()),
                None => self
                    .user(user_id)
                    .map(|user| user.display_name().to_owned()),
            };
            let name = name.map_or_else(|| format!("<@{id}>"), |name| format!("@{name}"));
            return Some((format!("{name} ({id})"), ended(rest)?));
        }
        let (id, rest) = read_id(inner.strip_prefix('#')?)?;
        let channel = self.channel(guild_id, id.parse().ok()?)?;
        let name = channel.name.as_ref().filter(|_| !channel.is_hidden())?;
        Some((format!("#{name}"), ended(rest)?))
    }
}

/// Reads an ID and the `>` after it, and gets the ID and what follows.
fn read_id(text: &str) -> Option<(&str, &str)> {
    let (id, rest) = text.split_once('>')?;
    let is_id = (17..=19).contains(&id.len()) && id.bytes().all(|byte| byte.is_ascii_digit());
    is_id.then_some((id, rest))
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn writes_names_instead_of_mentions() {
        let cache = Cache::new();
        let id = "100000000000000001";
        let guild = json!({
            "id": id, "name": "Paints", "owner_id": "5",
            "roles": [{ "id": id, "name": "Staff", "position": 0, "permissions": "0" }],
            "channels": [{ "id": id, "type": 0, "name": "general" }],
            "members": [{ "user": { "id": id, "username": "ada" }, "nick": "Ada", "roles": [] }],
        });
        cache.apply("GUILD_CREATE", &guild.to_string()).unwrap();
        let text = |text: &str| cache.with_names(id.parse().unwrap(), &text.replace("ID", id));
        assert_eq!(text("a <@ID> <@!ID>"), format!("a @Ada ({id}) @Ada ({id})"));
        assert_eq!(text("<@&ID> in <#ID>!"), "@Staff in #general!");
        assert_eq!(text("</lock now:ID>"), "/lock now");
        assert_eq!(text("<a:hi:ID>"), format!("<a\\:hi\\:{id}>"));
        let unknown = "<@200000000000000002>";
        assert_eq!(text(unknown), format!("{unknown} (200000000000000002)"));
        for same in ["<#200000000000000002>", "1 < 2 <", "<:a>", "<@12>", "<<b>"] {
            assert_eq!(text(same), same);
        }
    }
}
