//! What Repaint does to members' nicknames.

use std::sync::Arc;

use twilight_model::guild::Permissions;

use crate::{app::App, cache::member::Member, handling::Failure, ids::GuildId};

const CHARACTERS: &[u8; 36] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";

/// Makes a neutral nickname, such as `User A1B2C3D4`.
pub fn neutral_nickname() -> Result<String, Failure> {
    let mut name = "User ".to_owned();
    while name.len() < 13 {
        let mut bytes = [0; 16];
        let filled = getrandom::fill(&mut bytes);
        filled.map_err(|error| Failure::Other(format!("there's no randomness: {error}")))?;
        // Higher numbers would make some characters more likely than others.
        let fair = bytes.into_iter().filter(|byte| *byte < 252);
        let left = 13 - name.len();
        name.extend(
            fair.take(left)
                .map(|byte| char::from(CHARACTERS[usize::from(byte) % CHARACTERS.len()])),
        );
    }
    Ok(name)
}

impl App {
    /// Finds what keeps Repaint from changing a member's nickname, as the end of its message's
    /// name.
    pub async fn nickname_blocker(
        &self,
        guild_id: GuildId,
        target: &Arc<Member>,
    ) -> Result<Option<&'static str>, Failure> {
        let myself = self.myself(guild_id).await?;
        if !self.cache.outranks(guild_id, &myself, target) {
            return Ok(Some("bot_hierarchy"));
        }
        let permissions = self.cache.permissions(guild_id, &myself);
        let is_allowed = permissions.contains(Permissions::MANAGE_NICKNAMES);
        Ok((!is_allowed).then_some("bot_permission"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn makes_neutral_nicknames() {
        let name = neutral_nickname().unwrap();
        let code = name.strip_prefix("User ").unwrap();
        assert_eq!(code.len(), 8);
        assert!(code.bytes().all(|byte| CHARACTERS.contains(&byte)));
        assert_ne!(name, neutral_nickname().unwrap());
    }
}
