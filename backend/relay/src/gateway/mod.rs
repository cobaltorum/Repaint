//! The connection to Discord. Each shard's events go to its Redis stream, in the order Discord
//! sent them, where the core and the media service read them.

mod closes;
mod connection;
mod control;
pub mod discord;
mod frames;
mod owned;
mod publisher;
mod recovery;
#[cfg(test)]
mod tests;

use std::time::Duration;

use redis::{Client, aio::ConnectionManager};
use repaint_service::environment;
use tokio::{
    sync::{mpsc, watch},
    task::JoinSet,
};
use twilight_gateway::queue::InMemoryQueue;
use twilight_gateway::{ConfigBuilder, Intents, Session, Shard, ShardId};

use repaint_service::stream::read_ends;

use crate::{messages::Saves, statuses::Statuses};
use connection::Connection;
use control::Request;
use owned::Owned;
use publisher::{Outbox, Publisher};

/// What Repaint needs to hear from Discord. GUILD_PRESENCES is added for custom statuses.
const INTENTS: Intents = Intents::GUILDS
    .union(Intents::GUILD_MEMBERS)
    .union(Intents::GUILD_MESSAGES)
    .union(Intents::GUILD_WEBHOOKS)
    .union(Intents::MESSAGE_CONTENT)
    .union(Intents::GUILD_MODERATION)
    .union(Intents::AUTO_MODERATION_EXECUTION)
    .union(Intents::GUILD_VOICE_STATES)
    .union(Intents::GUILD_MESSAGE_REACTIONS);

/// How many of the core's requests may wait for one shard.
const REQUEST_CAPACITY: usize = 256;

/// How long the last events may take to reach Redis when stopping.
const DRAIN_TIMEOUT: Duration = Duration::from_secs(5);

/// The settings for the Discord connection, read from the environment.
pub struct Settings {
    pub token: String,
    pub redis_url: String,
    pub namespace: String,
    pub shard_count: u32,
    /// Whether members' custom statuses should be read, if Discord allows it.
    pub wants_statuses: bool,
}

impl Settings {
    pub fn read() -> Result<Self, String> {
        Ok(Self {
            token: environment::text("BOT_TOKEN").ok_or("Set BOT_TOKEN.")?,
            redis_url: environment::text("GATEWAY_REDIS_URL").ok_or("Set GATEWAY_REDIS_URL.")?,
            namespace: environment::namespace()?,
            shard_count: environment::number("SHARD_COUNT", 1, 1, 65_535)? as u32,
            wants_statuses: match environment::text("GATEWAY_STATUSES").as_deref() {
                None | Some("false") => false,
                Some("true") => true,
                Some(_) => return Err("GATEWAY_STATUSES must be true or false.".to_owned()),
            },
        })
    }
}

/// What every shard connects with.
#[derive(Clone)]
pub struct Gateway {
    pub token: String,
    pub namespace: String,
    pub shard_count: u32,
    pub client: Client,
    pub redis: ConnectionManager,
    /// Spaces out new sessions, which Discord limits.
    pub queue: InMemoryQueue,
    /// Where custom statuses are read, or none when they aren't.
    pub statuses: Option<Statuses>,
    /// Another address to connect to, for tests.
    pub url: Option<String>,
}

impl Gateway {
    /// Starts every shard.
    ///
    /// # Returns
    ///
    /// The running shards. One that ends with an error can't go on, and the relay should restart.
    pub fn start(
        &self,
        saves: Vec<Saves>,
        stopping: &watch::Receiver<bool>,
    ) -> JoinSet<Result<(), String>> {
        let mut shards = JoinSet::new();

        for (shard_id, saves) in (0..).zip(saves) {
            shards.spawn(self.clone().run_shard(shard_id, saves, stopping.clone()));
        }
        shards
    }

    /// Runs a shard from taking it over to giving it up.
    async fn run_shard(
        self,
        shard_id: u32,
        saves: Saves,
        stopping: watch::Receiver<bool>,
    ) -> Result<(), String> {
        let mut owned = Owned::new(self.redis.clone(), &self.namespace, shard_id);
        let mut stop = stopping.clone();

        tokio::select! {
            taken = owned.take() => taken?,
            _ = stop.wait_for(|is_stopping| *is_stopping) => return Ok(()),
        }

        let result = self.run_owned(shard_id, saves, &owned, stopping).await;
        owned.release().await;
        result
    }

    async fn run_owned(
        &self,
        shard_id: u32,
        mut saves: Saves,
        owned: &Owned,
        mut stopping: watch::Receiver<bool>,
    ) -> Result<(), String> {
        // Another relay may have written to the stream until now.
        let ends = read_ends(&mut self.redis.clone(), &owned.keys.stream).await?;
        if let Some((_, newest)) = ends {
            saves.miss(newest);
        }

        let intents = match &self.statuses {
            Some(_) => INTENTS | Intents::GUILD_PRESENCES,
            None => INTENTS,
        };
        // shortcut: with custom statuses on, a restart starts a new session. Resuming one would
        // forget which statuses were seen, and pass all of them on as new. Save them to resume.
        let resumed = match &self.statuses {
            Some(_) => None,
            None => owned.resumable(self.shard_count, intents.bits()).await?,
        };

        let mut config = ConfigBuilder::new(self.token.clone(), intents).queue(self.queue.clone());
        if let Some(url) = &self.url {
            config = config.proxy_url(url.clone());
        }
        if let Some(resumed) = &resumed {
            config = config
                .session(Session::new(resumed.sequence, resumed.session_id.clone()))
                .resume_url(resumed.url.clone());
        }

        let shard = Shard::with_config(ShardId::new(shard_id, self.shard_count), config.build());
        let (outbox, items) = Outbox::new();
        let (request_sender, requests) = mpsc::channel::<Request>(REQUEST_CAPACITY);
        let mut connection = Connection::new(
            shard_id,
            shard,
            outbox,
            requests,
            resumed,
            self.statuses.as_ref().map(Statuses::filter),
        );
        let mut publishing = std::pin::pin!(
            Publisher::new(owned.clone(), saves, self.shard_count, intents.bits()).run(items)
        );

        let result = tokio::select! {
            result = connection.run() => result,
            result = &mut publishing => return result,
            result = owned.keep() => result,
            never = control::listen(&self.client, owned, &self.namespace, request_sender) => match never {},
            _ = stopping.wait_for(|is_stopping| *is_stopping) => Ok(()),
        };

        // Discord keeps the session for a while, so the next start can go on with it. Whatever
        // doesn't reach Redis now is sent again then.
        connection.close().await;
        let _ = tokio::time::timeout(DRAIN_TIMEOUT, publishing).await;
        result
    }
}
