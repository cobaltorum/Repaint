//! Addresses of the images on Discord's servers.

use crate::{
    cache::{guild::Guild, member::User},
    ids::UserId,
};

const ORIGIN: &str = "https://cdn.discordapp.com";

/// Gets a user's own avatar, or the one Discord gives them without one.
pub fn avatar(user: &User) -> String {
    match &user.avatar {
        Some(hash) => image("avatars", user.id.get(), hash),
        None => default_avatar(user.id),
    }
}

fn default_avatar(id: UserId) -> String {
    format!("{ORIGIN}/embed/avatars/{}.png", (id.get() >> 22) % 6)
}

pub fn user_banner(user: &User) -> Option<String> {
    let hash = user.banner.as_deref()?;
    Some(image("banners", user.id.get(), hash))
}

pub fn guild_icon(guild: &Guild) -> Option<String> {
    let hash = guild.icon.as_deref()?;
    Some(image("icons", guild.id.get(), hash))
}

pub fn guild_banner(guild: &Guild) -> Option<String> {
    let hash = guild.banner.as_deref()?;
    Some(image("banners", guild.id.get(), hash))
}

fn image(folder: &str, id: u64, hash: &str) -> String {
    // Discord marks animated images in their name.
    let extension = if hash.starts_with("a_") {
        "gif"
    } else {
        "webp"
    };
    format!("{ORIGIN}/{folder}/{id}/{hash}.{extension}")
}
