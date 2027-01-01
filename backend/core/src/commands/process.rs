use std::fs;

use repaint_responses::{Kind, Rendered};
use repaint_service::log::{count, plural};
use repaint_text::format_duration;
use serde_json::json;

use crate::{
    app::App,
    lib::{
        handling::{Command, Reply},
        variables::object,
    },
};

/// Set on a message made of components.
const IS_COMPONENTS_V2: u64 = 1 << 15;

pub const PROCESS: Command = Command {
    name: "process",
    description: "Get information about the current process.",
    on_message: Some(|app, _, _, _| Box::pin(async move { Ok(describe(app)) })),
    ..Command::BASE
};

fn describe(app: &App) -> Reply {
    let text = |content: String| json!({ "type": 10, "content": content });
    let card = json!({
        "type": 17,
        "components": [
            text("### Statistics".to_owned()),
            { "type": 14, "spacing": 1 },
            text(format!("**Process**\n{}", describe_process(app))),
            text(format!("**Memory**\n{}", describe_memory())),
            text(format!("**Cache**\n{}", describe_cache(app))),
            text(format!("**Automod**\n{}", describe_automod(app))),
        ],
    });

    let message = Rendered::Ready {
        body: object!({
            "flags": IS_COMPONENTS_V2, "components": [card], "allowed_mentions": { "parse": [] },
        }),
        shortened: false,
    };

    Reply::new(message, Kind::Normal)
}

fn amount(amount: usize, noun: &str) -> String {
    plural(amount as u64, noun, &format!("{noun}s"))
}

fn describe_process(app: &App) -> String {
    format!(
        "{} up • {:.0} ms heartbeat • {}",
        format_duration(app.cache.now() as f64),
        app.pulse.latency(),
        amount(app.tasks.len(), "running task")
    )
}

/// Only Linux, where Repaint is hosted, says how much memory is used in a file.
fn describe_memory() -> String {
    let status = fs::read_to_string("/proc/self/status").unwrap_or_default();
    let used = status.lines().find_map(|line| line.strip_prefix("VmRSS:"));
    let kilobytes = used.and_then(|used| used.trim().split(' ').next()?.parse::<f64>().ok());
    kilobytes.map_or("Unknown".to_owned(), |used| {
        format!("{:.1} MB in use", used / 1_024.0)
    })
}

/// Threads count as channels.
fn describe_cache(app: &App) -> String {
    let counts = app.cache.counts();
    format!(
        "{} • {} • {}\n{} • {}",
        amount(counts.guilds, "server"),
        amount(counts.channels, "channel"),
        amount(counts.roles, "role"),
        amount(counts.members, "member"),
        amount(counts.users, "user")
    )
}

fn describe_automod(app: &App) -> String {
    let stats = app.automod.stats();
    format!(
        "{} inspected • {} • {} failed • {} rejected\n{} • {} • {} / {} queued",
        amount(stats.inspected_messages, "message"),
        plural(stats.matched_rules as u64, "match", "matches"),
        count(stats.failed_inspections as u64),
        count(stats.rejected_inspections as u64),
        amount(stats.thread_count, "thread"),
        amount(stats.loaded_guilds, "server"),
        count(stats.queued as u64),
        count(stats.queue_capacity as u64)
    )
}
