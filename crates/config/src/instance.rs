//! What whoever runs this copy of Repaint sets, in `repaint.config.yml`.

use repaint_text::parse_duration;
use serde_json::{Value, json};

use crate::{
    actions::{MAX_TIMER_DELAY, is_unique_by},
    guild::app_id,
    rules::{Rule, int, list, number, settings, switch, text},
};

settings! {
    pub struct Instance {
        pub database: Database = Database::rule(),
        pub plugins: PluginApi = PluginApi::rule().filled(),
        /// How AI Auto Moderation runs.
        pub detection: Detection = Detection::rule().filled(),
    }

    /// How often each job runs, in milliseconds.
    pub struct Database {
        /// Clears errors older than 14 days.
        pub bot_errors: CleanupJob = CleanupJob::rule().filled_from(every_hour()),
        pub messages: MessageJobs = MessageJobs::rule(),
        pub infractions: InfractionJobs = InfractionJobs::rule(),
        pub transcripts: CleanupJob = CleanupJob::rule().filled_from(every_hour()),
        pub reports: ReportJobs =
            ReportJobs::rule().filled_from(json!({ "expiration_job_interval": "5m" })),
    }

    pub struct CleanupJob {
        pub cleanup_interval: f64 = interval(),
    }

    pub struct MessageJobs {
        /// How long messages are kept.
        pub ttl: f64 = number().least(0.0),
        /// Runs cleanup rules, and records full servers, for those that got messages since the
        /// last time.
        pub insert_interval: f64 = interval(),
        /// Deletes expired messages.
        pub delete_interval: f64 = interval(),
    }

    pub struct InfractionJobs {
        pub removal_job_interval: f64 = interval(),
    }

    pub struct ReportJobs {
        pub expiration_job_interval: f64 = interval(),
    }

    pub struct PluginApi {
        /// The apps servers can connect by name, which no server can claim to be.
        pub apps: Vec<PluginApp> = list(PluginApp::rule())
            .at_most(100)
            .refine(|apps| is_unique_by(apps, "id"), "Register each app once.")
            .or_empty(),
        /// How many days a kind's older version still works after a newer one.
        pub version_grace_days: i64 = int().between(1, 365).default(90),
    }

    pub struct PluginApp {
        pub id: String = app_id().refine(
            |id| !id.as_str().is_some_and(|id| id.starts_with("own.")),
            "own. marks a server's own app.",
        ),
        pub name: String = text().trim().at_least(1).at_most(40),
    }

    pub struct Detection {
        pub jev: Jev = Jev::rule().filled(),
        /// How the media service reads media for scanning. That only happens in servers with an
        /// age-restricted alert channel.
        pub media: ScanMedia = ScanMedia::rule().filled(),
        pub queue: ScanQueue = ScanQueue::rule().filled(),
        /// Answers kept in memory for servers that reuse them on reposted media.
        pub reuse: ReusedAnswers = ReusedAnswers::rule().filled(),
        /// Whether members' custom statuses are read, which takes Discord's presence intent.
        pub statuses: bool = switch(false),
        pub sentiment: Sentiment = Sentiment::rule().filled(),
    }

    pub struct Jev {
        /// The model that scores content, or Jev's own choice.
        #[serde(skip_serializing_if = "Option::is_none")]
        pub model: Option<String> = text().trim().at_least(1).optional(),
        /// How long one attempt can take.
        pub timeout: f64 = interval().filled_from(json!("10s")),
        /// The most scans at once, across all servers.
        pub max_concurrency: i64 = int().positive().most(256.0).default(16),
        /// The account's own limit.
        pub requests_per_minute: i64 = int().positive().default(1_200),
        /// The most characters of blocked terms one Filter bypass check holds.
        pub bypass_characters: i64 = int().between(200, 20_000).default(2_000),
        /// Whether images are sent. Some gateways refuse them.
        pub images: bool = switch(true),
    }

    pub struct ScanMedia {
        /// The largest download.
        pub max_bytes: i64 = int()
            .positive()
            .most(100.0 * 1_024.0 * 1_024.0)
            .default(25 * 1_024 * 1_024),
        /// The most items read from one message, besides custom emojis.
        pub max_items: i64 = int().between(1, 10).default(4),
        /// The most frames from one animation or video.
        pub max_frames: i64 = int().between(1, 16).default(3),
        /// The most frames one scan sends.
        pub max_frames_per_scan: i64 = int().between(1, 16).default(8),
        /// A frame's longest edge, in pixels. Text in smaller ones is hard to read.
        pub max_edge: i64 = int().between(128, 2_048).default(1_024),
        /// How long downloading an item can take, and decoding it.
        pub timeout: f64 = interval().filled_from(json!("20s")),
    }

    pub struct ScanQueue {
        /// How long a message can wait before it's given up on.
        pub max_wait: f64 = interval().filled_from(json!("2m")),
        /// How many waiting messages make a server skip some with OpenAI's help.
        pub gate_depth: i64 = int().positive().default(25),
        /// How long that goes on after the queue shrinks.
        pub gate_cooldown: f64 = interval().filled_from(json!("2m")),
    }

    pub struct ReusedAnswers {
        pub lifetime: f64 = interval().filled_from(json!("1h")),
        pub max_entries: i64 = int().between(1, 100_000).default(5_000),
    }

    /// Reading OpenAI's scores to tell whether a channel is turning hostile.
    pub struct Sentiment {
        /// The most of those requests, across all servers. At 0 there are none.
        pub requests_per_minute: i64 = int().least(0.0).default(120),
    }
}

fn every_hour() -> Value {
    json!({ "cleanup_interval": "1h" })
}

/// A duration such as `5m`, read as milliseconds.
fn interval() -> Rule {
    text().trim().then(|value, issues| {
        let duration = value
            .as_str()
            .and_then(parse_duration)
            .filter(|time| *time > 0.0 && *time <= MAX_TIMER_DELAY as f64);
        if duration.is_none() {
            issues.add(
                Vec::new(),
                "Provide a positive duration supported by Node.js timers.",
            );
        }

        duration.map(Value::from)
    })
}
