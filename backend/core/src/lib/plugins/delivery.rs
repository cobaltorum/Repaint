//! Tells plugin apps what became of the cases their signals are in.

use std::{
    collections::HashMap,
    net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr},
    sync::Arc,
    time::Duration,
};

use diesel::{QueryResult, prelude::*};
use diesel_async::{AsyncConnection, RunQueryDsl};
use futures_util::{StreamExt, stream};
use hmac::{Hmac, KeyInit, Mac};
use jiff::{SignedDuration, Timestamp};
use repaint_database::tables::{plugin_notice, plugin_webhook};
use repaint_text::length;
use reqwest::{Url, header::CONTENT_TYPE, redirect::Policy};
use serde_json::Value;
use sha2::Sha256;
use tokio::{net::lookup_host, time::timeout};

use super::store::{SecretKey, Webhook, hex};
use crate::{
    app::App,
    lib::{
        error_log::{Problem, Report},
        handling::{Failure, Place},
        utils::GuildId,
    },
};

const SEND_TIMEOUT: Duration = Duration::from_secs(5);
const MAX_ADDRESS_LENGTH: usize = 500;

/// How long a notice waits after each time it couldn't be sent.
const RETRY_AFTER: [SignedDuration; 6] = [
    SignedDuration::from_mins(1),
    SignedDuration::from_mins(5),
    SignedDuration::from_mins(30),
    SignedDuration::from_hours(2),
    SignedDuration::from_hours(6),
    SignedDuration::from_hours(24),
];

/// How old notices get, since the last retry comes after up to a day and the ones before it.
const KEPT: SignedDuration = SignedDuration::from_hours(48);

/// How long nobody else takes a notice that's being sent.
const LEASE: SignedDuration = SignedDuration::from_mins(2);

/// The most notices sent in one go, and to one app.
const MAX_SENT: usize = 100;
const MAX_SENT_TO_APP: usize = 5;

/// How many apps are sent to at the same time.
const AT_ONCE: usize = 10;

/// Networks that aren't on the public internet, as an address and how many of its bits count.
const PRIVATE_4: [(Ipv4Addr, u32); 15] = [
    (Ipv4Addr::new(0, 0, 0, 0), 8),
    (Ipv4Addr::new(10, 0, 0, 0), 8),
    (Ipv4Addr::new(100, 64, 0, 0), 10),
    (Ipv4Addr::new(127, 0, 0, 0), 8),
    (Ipv4Addr::new(169, 254, 0, 0), 16),
    (Ipv4Addr::new(172, 16, 0, 0), 12),
    (Ipv4Addr::new(192, 0, 0, 0), 24),
    (Ipv4Addr::new(192, 0, 2, 0), 24),
    (Ipv4Addr::new(192, 88, 99, 0), 24),
    (Ipv4Addr::new(192, 168, 0, 0), 16),
    (Ipv4Addr::new(198, 18, 0, 0), 15),
    (Ipv4Addr::new(198, 51, 100, 0), 24),
    (Ipv4Addr::new(203, 0, 113, 0), 24),
    (Ipv4Addr::new(224, 0, 0, 0), 4),
    (Ipv4Addr::new(240, 0, 0, 0), 4),
];

/// The only public IPv6 addresses, except for the networks below: protocol assignments such as
/// Teredo, documentation, and 6to4, which wraps an IPv4 address.
const PUBLIC_6: (Ipv6Addr, u32) = (Ipv6Addr::new(0x2000, 0, 0, 0, 0, 0, 0, 0), 3);
const PRIVATE_6: [(Ipv6Addr, u32); 4] = [
    (Ipv6Addr::new(0x2001, 0, 0, 0, 0, 0, 0, 0), 23),
    (Ipv6Addr::new(0x2001, 0xdb8, 0, 0, 0, 0, 0, 0), 32),
    (Ipv6Addr::new(0x2002, 0, 0, 0, 0, 0, 0, 0), 16),
    (Ipv6Addr::new(0x3fff, 0, 0, 0, 0, 0, 0, 0), 20),
];

fn is_public(address: IpAddr) -> bool {
    match address {
        IpAddr::V4(address) => !PRIVATE_4
            .iter()
            .any(|(network, bits)| (address.to_bits() ^ network.to_bits()) >> (32 - bits) == 0),
        IpAddr::V6(address) => {
            let is_in = |(network, bits): &(Ipv6Addr, u32)| {
                (address.to_bits() ^ network.to_bits()) >> (128 - bits) == 0
            };
            is_in(&PUBLIC_6) && !PRIVATE_6.iter().any(is_in)
        }
    }
}

/// The address in a URL's host, when it isn't a name.
fn address_in(host: &str) -> Option<IpAddr> {
    let bare = host
        .strip_prefix('[')
        .and_then(|host| host.strip_suffix(']'));
    bare.unwrap_or(host).parse().ok()
}

/// Checks where an app wants to hear about cases.
///
/// # Errors
///
/// Returns what's wrong with it, for the server's staff.
pub fn read_address(typed: &str) -> Result<Url, &'static str> {
    let url = Url::parse(typed).map_err(|_| "That isn't a web address.")?;
    if length(typed) > MAX_ADDRESS_LENGTH {
        return Err("That address is too long.");
    }
    if url.scheme() != "https" || url.port().is_some() {
        return Err("Use an https address, on its usual port.");
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err("Leave names and passwords out of it.");
    }

    let host = url.host_str().unwrap_or_default();
    let is_fine = match address_in(host) {
        Some(address) => is_public(address),
        None => host.contains('.') && !host.ends_with(".localhost"),
    };

    is_fine
        .then_some(url)
        .ok_or("Use an address on the public internet.")
}

/// Why a notice wasn't delivered, as the dashboard knows it.
type Undelivered = String;

/// Finds where a URL leads. The name is looked up only once, so it can't lead elsewhere between
/// the check and the request.
async fn look_up(host: &str) -> Result<SocketAddr, Undelivered> {
    let found: Vec<SocketAddr> = match address_in(host) {
        Some(address) => vec![SocketAddr::new(address, 443)],
        None => {
            let found = lookup_host((host, 443)).await;
            found.map_err(|_| "failed".to_owned())?.collect()
        }
    };

    let first = found.first().copied();
    first
        .filter(|_| found.iter().all(|found| is_public(found.ip())))
        .ok_or_else(|| "not_public".to_owned())
}

async fn post(url: &str, secret: &str, body: String) -> Result<(), Undelivered> {
    let url = read_address(url).map_err(|_| "not_public".to_owned())?;
    let host = url.host_str().unwrap_or_default().to_owned();
    let address = look_up(&host).await?;
    let failed = |_| "failed".to_owned();
    let client = reqwest::Client::builder()
        .no_proxy()
        .redirect(Policy::none())
        .resolve(&host, address)
        .user_agent("Repaint-Plugins")
        .build()
        .map_err(failed)?;

    let timestamp = Timestamp::now().as_second();
    let sent = client
        .post(url)
        .header(CONTENT_TYPE, "application/json")
        .header("Repaint-Timestamp", timestamp)
        .header("Repaint-Signature", sign(secret, timestamp, &body))
        .body(body)
        .send()
        .await;

    let status = sent.map_err(|_| "unreachable".to_owned())?.status();

    if status.is_success() {
        Ok(())
    } else {
        Err(format!("status_{}", status.as_u16()))
    }
}

fn sign(secret: &str, timestamp: i64, body: &str) -> String {
    let mut signature =
        Hmac::<Sha256>::new_from_slice(secret.as_bytes()).expect("any length of key works");
    signature.update(format!("{timestamp}.{body}").as_bytes());
    format!("v1={}", hex(&signature.finalize().into_bytes()))
}

#[derive(Queryable, Selectable)]
#[diesel(table_name = plugin_notice)]
struct Notice {
    guild_id: String,
    app_id: String,
    id: i32,
    payload: Value,
    attempts: i32,
}

impl App {
    /// Sends what apps haven't heard yet, and forgets what they never will.
    pub async fn send_plugin_notices(self: &Arc<Self>) -> Result<(), Failure> {
        let Some(key) = &self.plugins.secret_key else {
            return Ok(());
        };

        let mut connection = self.database.get().await?;
        let old = plugin_notice::created_at.le(Timestamp::now() - KEPT);
        diesel::delete(plugin_notice::table.filter(old))
            .execute(&mut connection)
            .await?;
        drop(connection);

        let mut lanes: HashMap<(String, String), Vec<Notice>> = HashMap::new();
        for notice in self.take_notices().await? {
            let lane = (notice.guild_id.clone(), notice.app_id.clone());
            lanes.entry(lane).or_default().push(notice);
        }

        // An app's notices go one after another, so a slow one only holds up its own.
        stream::iter(lanes.into_values())
            .for_each_concurrent(AT_ONCE, |notices| async move {
                for notice in notices {
                    if let Err(failure) = self.send_notice(key, &notice).await {
                        let place = Place {
                            guild_id: notice.guild_id.parse().ok(),
                            ..Place::default()
                        };
                        self.report(&failure, "Could not send a plugin notice.", place);
                    }
                }
            })
            .await;

        Ok(())
    }

    async fn take_notices(&self) -> Result<Vec<Notice>, Failure> {
        let guild_ids: Vec<_> = self
            .cache
            .guild_ids()
            .iter()
            .map(ToString::to_string)
            .collect();

        let mut connection = self.database.get().await?;
        let taken = connection
            .transaction(async |connection| -> QueryResult<_> {
                let now = Timestamp::now();
                let mut due: Vec<Notice> = plugin_notice::table
                    .filter(plugin_notice::next_at.le(now))
                    .filter(plugin_notice::guild_id.eq_any(&guild_ids))
                    .order((plugin_notice::next_at, plugin_notice::id))
                    .limit(MAX_SENT as i64 * 5)
                    .select(Notice::as_select())
                    .for_update()
                    .skip_locked()
                    .load(connection)
                    .await?;

                let mut taken: HashMap<(String, String), usize> = HashMap::new();
                due.retain(|notice| {
                    let lane = (notice.guild_id.clone(), notice.app_id.clone());
                    let count = taken.entry(lane).or_default();
                    *count += 1;
                    *count <= MAX_SENT_TO_APP
                });
                due.truncate(MAX_SENT);

                for notice in &due {
                    let notice = (&notice.guild_id, &notice.app_id, notice.id);
                    diesel::update(plugin_notice::table.find(notice))
                        .set(plugin_notice::next_at.eq(now + LEASE))
                        .execute(connection)
                        .await?;
                }

                Ok(due)
            })
            .await?;

        Ok(taken)
    }

    async fn send_notice(&self, key: &SecretKey, notice: &Notice) -> Result<(), Failure> {
        use plugin_webhook as webhook;

        let app = (&notice.guild_id, &notice.app_id);
        let own = plugin_notice::table.find((&notice.guild_id, &notice.app_id, notice.id));

        let mut connection = self.database.get().await?;
        let found: Option<Webhook> = webhook::table
            .find(app)
            .select(Webhook::as_select())
            .first(&mut connection)
            .await
            .optional()?;
        let Some(found) = found else {
            diesel::delete(own).execute(&mut connection).await?;
            return Ok(());
        };

        // Sending may take seconds, so the connection is given back for it.
        drop(connection);

        let sent = match key.open(&found.secret) {
            Ok(secret) => {
                let sending = post(&found.url, &secret, notice.payload.to_string());
                let late = |_| Err("timeout".to_owned());
                timeout(SEND_TIMEOUT, sending).await.unwrap_or_else(late)
            }
            Err(failure) => {
                let guild_id: Option<GuildId> = notice.guild_id.parse().ok();
                let place = guild_id.map_or_else(Place::default, Place::server);
                self.report(&failure, "Could not send a plugin notice.", place);
                Err("failed".to_owned())
            }
        };

        let now = Timestamp::now();

        let mut connection = self.database.get().await?;
        let Err(why) = sent else {
            diesel::delete(own).execute(&mut connection).await?;
            diesel::update(webhook::table.find(app))
                .set((
                    webhook::delivered_at.eq(now),
                    webhook::failed_at.eq(None::<Timestamp>),
                    webhook::failure.eq(None::<String>),
                    webhook::is_reported.eq(false),
                ))
                .execute(&mut connection)
                .await?;
            return Ok(());
        };

        diesel::update(webhook::table.find(app))
            .set((webhook::failed_at.eq(now), webhook::failure.eq(why)))
            .execute(&mut connection)
            .await?;

        // The server is told once, until something arrives again.
        let unreported = webhook::table
            .find(app)
            .filter(webhook::is_reported.eq(false));
        let is_first = diesel::update(unreported)
            .set(webhook::is_reported.eq(true))
            .execute(&mut connection)
            .await?;
        if let (1.., Ok(guild_id)) = (is_first, notice.guild_id.parse()) {
            let operation = format!("Send word of cases to the plugin app {}.", notice.app_id);
            let report = Report::new(guild_id, Problem::PluginWebhookFailing, &operation);
            self.errors.record(report);
        }

        let wait = usize::try_from(notice.attempts).ok();
        match wait.and_then(|attempts| RETRY_AFTER.get(attempts)) {
            None => diesel::delete(own).execute(&mut connection).await?,
            Some(wait) => {
                diesel::update(own)
                    .set((
                        plugin_notice::attempts.eq(notice.attempts + 1),
                        plugin_notice::next_at.eq(now + *wait),
                    ))
                    .execute(&mut connection)
                    .await?
            }
        };

        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn checks_addresses() {
        for fine in [
            "https://example.com/hook?a=1",
            "https://example.com:443",
            "https://8.8.8.8/",
            "https://[2606:4700::1111]/",
        ] {
            assert!(read_address(fine).is_ok(), "{fine}");
        }

        let private = "Use an address on the public internet.";
        for (wrong, problem) in [
            ("example", "That isn't a web address."),
            (
                "http://example.com",
                "Use an https address, on its usual port.",
            ),
            (
                "https://example.com:8443",
                "Use an https address, on its usual port.",
            ),
            (
                "https://a:b@example.com",
                "Leave names and passwords out of it.",
            ),
            ("https://localhost", private),
            ("https://a.localhost", private),
            ("https://127.1", private),
            ("https://10.1.2.3", private),
            ("https://172.31.0.1", private),
            ("https://100.127.0.1", private),
            ("https://169.254.169.254", private),
            ("https://[::1]", private),
            ("https://[::ffff:8.8.8.8]", private),
            ("https://[2001:db8::1]", private),
            ("https://[2002:7f00:1::]", private),
            ("https://[fd00::1]", private),
        ] {
            assert_eq!(read_address(wrong), Err(problem), "{wrong}");
        }

        assert!(is_public("172.32.0.1".parse().unwrap()));
        assert!(is_public("198.20.0.1".parse().unwrap()));
    }

    #[test]
    fn signs_like_the_typescript_version() {
        assert_eq!(sign("whsec_test", 1_700_000_000, "{}"), SIGNATURE);
    }
    const SIGNATURE: &str = "v1=35495024f4ef3f94e5a93e22221544c4b75e9a42300cd965ab81cb85cd994e91";
}
