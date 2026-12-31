//! Connections to PostgreSQL.

use std::{sync::Arc, time::Duration};

use diesel::{ConnectionError, ConnectionResult};
use diesel_async::{
    AsyncPgConnection,
    pooled_connection::{
        AsyncDieselConnectionManager, ManagerConfig,
        deadpool::{Object, Pool, PoolError},
    },
};
use rustls::{ClientConfig, RootCertStore, crypto::aws_lc_rs};
use tokio_postgres::{NoTls, config::SslMode};
use tokio_postgres_rustls::MakeRustlsConnect;
use url::Url;

/// The most connections open at once.
const MAX_CONNECTIONS: usize = 10;

const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);

/// A connection that goes back to the others once it's dropped.
pub type Connection = Object<AsyncPgConnection>;

/// Why something in the database didn't work.
#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error("the database can't be reached: {0}")]
    Unreachable(#[from] PoolError),
    #[error(transparent)]
    Query(#[from] diesel::result::Error),
}

/// The main database.
#[derive(Clone)]
pub struct Database {
    pool: Pool<AsyncPgConnection>,
}

impl Database {
    /// Prepares connections, which open when they're first needed.
    ///
    /// # Errors
    ///
    /// Returns an error when the address isn't one.
    pub fn new(address: &str) -> Result<Self, String> {
        let target = Arc::new(Target::parse(address)?);
        let mut config = ManagerConfig::default();
        config.custom_setup = Box::new(move |_| {
            let target = Arc::clone(&target);
            Box::pin(async move { target.connect().await })
        });

        let manager = AsyncDieselConnectionManager::new_with_config(address, config);
        let pool = Pool::builder(manager)
            .max_size(MAX_CONNECTIONS)
            .build()
            .map_err(|error| error.to_string())?;

        Ok(Self { pool })
    }

    /// Gets a connection, waiting for one when all are in use.
    ///
    /// # Errors
    ///
    /// Returns an error when the database can't be reached.
    pub async fn get(&self) -> Result<Connection, Error> {
        Ok(self.pool.get().await?)
    }
}

/// Where the database is, and whether to connect to it with TLS.
pub struct Target {
    pub(crate) config: tokio_postgres::Config,
    pub(crate) tls: Option<MakeRustlsConnect>,
}

impl Target {
    /// Reads an address such as `postgresql://user:password@host/repaint`. With any `sslmode`
    /// but `disable`, the server's certificate has to be valid.
    pub fn parse(address: &str) -> Result<Self, String> {
        // None of these may quote the address, since it holds the password.
        let mut url = Url::parse(address).map_err(|_| "DATABASE_URL isn't a valid address.")?;
        let mut wants_tls = false;
        let mut options = Vec::new();
        for (name, value) in url.query_pairs() {
            match &*name {
                "sslmode" => wants_tls = value != "disable",
                // Only Prisma knows these.
                "schema" | "connection_limit" | "pool_timeout" | "uselibpqcompat" => {}
                _ => options.push((name.into_owned(), value.into_owned())),
            }
        }
        url.set_query(None);
        if !options.is_empty() {
            url.query_pairs_mut().extend_pairs(options);
        }

        let mut config: tokio_postgres::Config = url
            .as_str()
            .parse()
            .map_err(|_| "DATABASE_URL isn't a valid address.")?;
        config
            .application_name("repaint")
            .connect_timeout(CONNECT_TIMEOUT)
            .ssl_mode(if wants_tls {
                SslMode::Require
            } else {
                SslMode::Disable
            });

        let tls = if wants_tls { Some(tls()?) } else { None };
        Ok(Self { config, tls })
    }

    /// Opens a connection.
    pub async fn connect(&self) -> ConnectionResult<AsyncPgConnection> {
        let failed = |error: tokio_postgres::Error| {
            // The reason is in the source; the error itself only says which part failed.
            let reason = std::error::Error::source(&error).map(ToString::to_string);
            ConnectionError::BadConnection(reason.unwrap_or_else(|| error.to_string()))
        };

        match &self.tls {
            Some(tls) => {
                let (client, connection) =
                    self.config.connect(tls.clone()).await.map_err(failed)?;
                AsyncPgConnection::try_from_client_and_connection(client, connection).await
            }
            None => {
                let (client, connection) = self.config.connect(NoTls).await.map_err(failed)?;
                AsyncPgConnection::try_from_client_and_connection(client, connection).await
            }
        }
    }
}

fn tls() -> Result<MakeRustlsConnect, String> {
    let roots = RootCertStore {
        roots: webpki_roots::TLS_SERVER_ROOTS.to_vec(),
    };
    let config = ClientConfig::builder_with_provider(Arc::new(aws_lc_rs::default_provider()))
        .with_safe_default_protocol_versions()
        .map_err(|error| error.to_string())?
        .with_root_certificates(roots)
        .with_no_client_auth();

    Ok(MakeRustlsConnect::new(config))
}
