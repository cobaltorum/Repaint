//! Hearing about changes that other programs, such as the dashboard, make in the database.

use std::{convert::Infallible, time::Duration};

use diesel_async::{AsyncPgConnection, SimpleAsyncConnection};
use futures_util::StreamExt;
use repaint_service::{
    info,
    log::{self, Outage},
    warning,
};
use tokio::time;

use crate::connect::Target;

const RETRY_DELAY: Duration = Duration::from_secs(1);

/// How often a quiet connection is checked, since a lost one looks the same as a quiet one.
const CHECK_EVERY: Duration = Duration::from_secs(30);

/// Something to react to.
#[derive(Debug, PartialEq, Eq)]
pub enum Notice {
    /// What was sent on a channel.
    Received { channel: String, payload: String },
    /// Nothing was heard for a moment, so anything may have changed.
    Missed,
}

/// Listens for as long as the program runs.
///
/// # Errors
///
/// Returns an error only when the address isn't one.
pub async fn listen(
    address: &str,
    channels: &[&str],
    mut handle: impl FnMut(Notice),
) -> Result<Infallible, String> {
    let target = Target::parse(address)?;
    let commands: String = channels
        .iter()
        .map(|channel| format!("LISTEN \"{channel}\";"))
        .collect();
    let mut outage = Outage::new("trying again every second");
    let mut was_listening = false;

    loop {
        let problem = match target.connect().await {
            Ok(mut connection) => match connection.batch_execute(&commands).await {
                Ok(()) => {
                    if let Some(lasted) = outage.recover() {
                        info!(
                            "Changes in the database are heard again after {}.",
                            log::duration(lasted)
                        );
                    }
                    if was_listening {
                        handle(Notice::Missed);
                    }
                    was_listening = true;
                    receive(&mut connection, &mut handle).await
                }
                Err(error) => error.to_string(),
            },
            Err(error) => error.to_string(),
        };

        if let Some(progress) = outage.fail() {
            warning!("Changes in the database can't be heard ({problem}); {progress}.");
        }
        time::sleep(RETRY_DELAY).await;
    }
}

/// Passes on notices until the connection is lost.
///
/// # Returns
///
/// Why it was lost.
async fn receive(connection: &mut AsyncPgConnection, handle: &mut impl FnMut(Notice)) -> String {
    loop {
        let next = {
            let mut notices = std::pin::pin!(connection.notifications_stream());
            time::timeout(CHECK_EVERY, notices.next()).await
        };

        match next {
            Ok(Some(Ok(notice))) => handle(Notice::Received {
                channel: notice.channel,
                payload: notice.payload,
            }),
            Ok(Some(Err(error))) => return error.to_string(),
            Ok(None) => return "the connection closed".to_owned(),
            Err(_) => {
                match time::timeout(CHECK_EVERY, connection.batch_execute("SELECT 1")).await {
                    Ok(Ok(())) => {}
                    Ok(Err(error)) => return error.to_string(),
                    Err(_) => return "it stopped answering".to_owned(),
                }
            }
        }
    }
}
