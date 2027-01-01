//! Decides which messages and profiles are scanned, and what happens to what that finds.

use std::iter;

use repaint_config::detection::ContentAnalysis;

use crate::{
    app::App,
    lib::{
        handling::IncomingMessage,
        logging::names,
        utils::{ChannelId, GuildId, RoleId},
    },
};

/// Where a message is and who sent it, as far as that decides whether it's read.
#[derive(Clone, Debug)]
pub struct Scope {
    /// Its channel, then what that's in.
    pub channel_ids: Vec<ChannelId>,
    /// Whether what a channel is in couldn't be told.
    pub is_chain_broken: bool,
    /// None when they aren't known.
    pub role_ids: Option<Vec<RoleId>>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub enum Verdict {
    Scanned,
    /// It may be something the server leaves out.
    Unknown,
    LeftOut,
}

impl Scope {
    pub fn channel_verdict(&self, settings: &ContentAnalysis) -> Verdict {
        let (included, excluded) = (&settings.include_channels, &settings.exclude_channels);
        let is_listed = |list: &[String]| self.channel_ids.iter().any(|id| names(list, *id));
        if is_listed(excluded) {
            return Verdict::LeftOut;
        }
        let is_included = included.is_empty() || is_listed(included);
        // A channel further up could be on either list.
        match is_included {
            _ if self.is_chain_broken && (!excluded.is_empty() || !is_included) => Verdict::Unknown,
            true => Verdict::Scanned,
            false => Verdict::LeftOut,
        }
    }

    pub fn verdict(&self, settings: &ContentAnalysis) -> Verdict {
        let author = author_verdict(settings, self.role_ids.as_deref());
        self.channel_verdict(settings).max(author)
    }
}

pub fn author_verdict(settings: &ContentAnalysis, roles: Option<&[RoleId]>) -> Verdict {
    if settings.immune_roles.is_empty() {
        return Verdict::Scanned;
    }
    let is_immune = |id: &RoleId| names(&settings.immune_roles, *id);
    match roles {
        None => Verdict::Unknown,
        Some(roles) if roles.iter().any(is_immune) => Verdict::LeftOut,
        Some(_) => Verdict::Scanned,
    }
}

#[derive(Default)]
pub struct Scans;
impl Scans {
    pub fn gated(&self) -> Vec<GuildId> {
        Vec::new()
    }
}

impl App {
    pub fn scope_of(&self, message: &IncomingMessage) -> Scope {
        // A webhook is no member, so it has no roles to be immune by.
        let member = message.member.as_ref().map(|member| member.roles.to_vec());
        let role_ids = member.or_else(|| message.webhook_id.map(|_| Vec::new()));
        self.scope_in(message.guild_id, message.channel_id, role_ids)
    }

    /// Describes what someone with some roles says in a channel.
    pub fn scope_in(
        &self,
        guild_id: GuildId,
        channel_id: ChannelId,
        role_ids: Option<Vec<RoleId>>,
    ) -> Scope {
        let parent = |id: &ChannelId| self.cache.channel(guild_id, *id)?.parent_id;
        let chain = iter::successors(Some(channel_id), parent);
        let channel_ids: Vec<_> = chain.take(3).collect();
        let last = channel_ids.last().copied().unwrap_or(channel_id);
        Scope {
            is_chain_broken: channel_ids.len() < 3 && self.cache.channel(guild_id, last).is_none(),
            channel_ids,
            role_ids,
        }
    }
}
