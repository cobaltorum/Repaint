//! Saving what's remembered about a shard's servers, so a restart can go on from there.

use std::sync::Arc;

use serde::{Deserialize, Serialize};

use crate::cache::{
    Cache, GuildState, Kept, Me,
    channel::Channel,
    guild::{Guild, Role},
    member::Member,
    update::is_on_shard,
};

/// What was remembered about one shard's servers.
#[derive(Deserialize, Serialize)]
pub struct SavedShard {
    me: Option<Me>,
    guilds: Vec<SavedGuild>,
}

#[derive(Deserialize, Serialize)]
struct SavedGuild {
    guild: Arc<Guild>,
    channels: Vec<Arc<Channel>>,
    roles: Vec<Arc<Role>>,
    members: Vec<Arc<Member>>,
}

impl Cache {
    /// Gets what's remembered about a shard's servers.
    pub fn capture(&self, shard_id: u32, shard_count: u32) -> SavedShard {
        let state = self.read();
        let guilds = state
            .guilds
            .iter()
            .filter(|(id, _)| is_on_shard(**id, shard_id, shard_count))
            .map(|(_, state)| SavedGuild {
                guild: Arc::clone(&state.guild),
                channels: state.channels.values().cloned().collect(),
                roles: state.roles.values().cloned().collect(),
                members: state
                    .members
                    .values()
                    .map(|member| Arc::clone(&member.value))
                    .collect(),
            })
            .collect();

        SavedShard {
            me: state.me.clone(),
            guilds,
        }
    }

    /// Replaces what's remembered about a shard's servers with what was saved.
    pub fn restore(&self, saved: SavedShard, shard_id: u32, shard_count: u32) {
        self.forget_shard(shard_id, shard_count);

        let now = self.now();
        let mut state = self.write();
        if let Some(me) = saved.me {
            state.me = Some(me);
        }

        for saved in saved.guilds {
            let mut members = std::collections::HashMap::with_capacity(saved.members.len());
            for member in saved.members {
                // Each saved member has its own copy of the user, so share those again.
                let mut member = Arc::unwrap_or_clone(member);
                member.user = state.remember_user(Arc::unwrap_or_clone(member.user), now);
                members.insert(member.id(), Kept::new(Arc::new(member), now));
            }

            state.guilds.insert(
                saved.guild.id,
                GuildState {
                    guild: saved.guild,
                    channels: saved
                        .channels
                        .into_iter()
                        .map(|channel| (channel.id, channel))
                        .collect(),
                    roles: saved
                        .roles
                        .into_iter()
                        .map(|role| (role.id, role))
                        .collect(),
                    members,
                },
            );
        }
    }
}
