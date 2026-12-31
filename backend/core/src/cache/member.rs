//! What Repaint remembers about people: their account, and who they are in one server.

use std::sync::Arc;

use serde::{Deserialize, Serialize};
use twilight_model::util::Timestamp;

use crate::{
    cache::fields::{or_default, present},
    ids::{GuildId, RoleId, UserId},
};

/// A Discord account.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize)]
pub struct User {
    pub id: UserId,
    pub username: Box<str>,
    pub global_name: Option<Box<str>>,
    /// Only bots still have one. Everyone else has 0.
    #[serde(default, with = "discriminator")]
    pub discriminator: u16,
    pub avatar: Option<Box<str>>,
    /// Discord leaves this out of most events, so none doesn't mean there's no banner.
    pub banner: Option<Box<str>>,
    pub avatar_decoration_data: Option<Box<AvatarDecoration>>,
    pub primary_guild: Option<Box<PrimaryGuild>>,
    #[serde(default, deserialize_with = "or_default")]
    pub bot: bool,
}

impl User {
    /// Gets the name that servers show for people without a nickname.
    pub fn display_name(&self) -> &str {
        self.global_name.as_deref().unwrap_or(&self.username)
    }

    /// Gets the discriminator the way Discord writes it.
    pub fn discriminator(&self) -> String {
        match self.discriminator {
            0 => "0".to_owned(),
            number => format!("{number:04}"),
        }
    }

    /// Gets the username, with the discriminator if there is one.
    pub fn tag(&self) -> String {
        match self.discriminator {
            0 => self.username.to_string(),
            _ => format!("{}#{}", self.username, self.discriminator()),
        }
    }
}

/// Discord sends discriminators as text.
mod discriminator {
    use serde::{Deserialize, Deserializer, Serializer};

    pub fn serialize<S: Serializer>(number: &u16, output: S) -> Result<S::Ok, S::Error> {
        output.collect_str(number)
    }

    pub fn deserialize<'de, D: Deserializer<'de>>(input: D) -> Result<u16, D::Error> {
        let text = Option::<Box<str>>::deserialize(input)?;
        Ok(text.and_then(|text| text.parse().ok()).unwrap_or_default())
    }
}

/// The picture around an avatar.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize)]
pub struct AvatarDecoration {
    pub asset: Box<str>,
}

/// The server whose tag a user wears next to their name.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize)]
pub struct PrimaryGuild {
    pub identity_guild_id: Option<GuildId>,
    pub identity_enabled: Option<bool>,
    pub tag: Option<Box<str>>,
    pub badge: Option<Box<str>>,
}

/// A member of a server.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize)]
pub struct Member {
    pub user: Arc<User>,
    pub nick: Option<Box<str>>,
    pub avatar: Option<Box<str>>,
    pub banner: Option<Box<str>>,
    pub avatar_decoration_data: Option<Box<AvatarDecoration>>,
    pub roles: Box<[RoleId]>,
    pub joined_at: Option<Timestamp>,
    /// Since when they boost the server.
    pub premium_since: Option<Timestamp>,
    pub communication_disabled_until: Option<Timestamp>,
}

impl Member {
    pub fn id(&self) -> UserId {
        self.user.id
    }

    pub fn display_name(&self) -> &str {
        self.nick
            .as_deref()
            .unwrap_or_else(|| self.user.display_name())
    }
}

/// What an event says about a member. What it leaves out, which isn't the same as null, didn't
/// change.
#[derive(Debug, Default, Deserialize)]
pub struct MemberPatch {
    /// Left out where the event has the account elsewhere, as messages do.
    pub user: Option<User>,
    #[serde(default, deserialize_with = "present")]
    nick: Option<Option<Box<str>>>,
    #[serde(default, deserialize_with = "present")]
    avatar: Option<Option<Box<str>>>,
    #[serde(default, deserialize_with = "present")]
    banner: Option<Option<Box<str>>>,
    #[serde(default, deserialize_with = "present")]
    avatar_decoration_data: Option<Option<Box<AvatarDecoration>>>,
    roles: Option<Box<[RoleId]>>,
    #[serde(default, deserialize_with = "present")]
    joined_at: Option<Option<Timestamp>>,
    #[serde(default, deserialize_with = "present")]
    premium_since: Option<Option<Timestamp>>,
    #[serde(default, deserialize_with = "present")]
    communication_disabled_until: Option<Option<Timestamp>>,
}

impl MemberPatch {
    /// Builds the member this describes.
    ///
    /// # Arguments
    ///
    /// * `known` - What was known about the member, for what this leaves out.
    /// * `user` - The member's account.
    pub fn apply(self, known: Option<&Member>, user: Arc<User>) -> Member {
        fn pick<Field: Clone>(
            patch: Option<Option<Field>>,
            known: Option<&Option<Field>>,
        ) -> Option<Field> {
            patch.unwrap_or_else(|| known.cloned().flatten())
        }

        Member {
            user,
            nick: pick(self.nick, known.map(|member| &member.nick)),
            avatar: pick(self.avatar, known.map(|member| &member.avatar)),
            banner: pick(self.banner, known.map(|member| &member.banner)),
            avatar_decoration_data: pick(
                self.avatar_decoration_data,
                known.map(|member| &member.avatar_decoration_data),
            ),
            roles: self
                .roles
                .or_else(|| known.map(|member| member.roles.clone()))
                .unwrap_or_default(),
            joined_at: pick(self.joined_at, known.map(|member| &member.joined_at)),
            premium_since: pick(
                self.premium_since,
                known.map(|member| &member.premium_since),
            ),
            communication_disabled_until: pick(
                self.communication_disabled_until,
                known.map(|member| &member.communication_disabled_until),
            ),
        }
    }
}
