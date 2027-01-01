//! What happens at regular times instead of after an event.

use std::{sync::Arc, time::Duration};

use futures_util::future::BoxFuture;
use repaint_config::instance::Database;
use tokio::{task::JoinSet, time};

use crate::{
    app::App,
    lib::{
        audit_log, custom_commands, error_log,
        handling::{Failure, Place},
        infractions, locks, messages, reports, reviews, slowmode, transcripts,
    },
};

type Run = fn(Arc<App>) -> BoxFuture<'static, Result<(), Failure>>;

struct Job {
    /// Names it in logs.
    name: &'static str,
    /// How long it waits between two runs, in milliseconds.
    every: f64,
    run: Run,
}

fn jobs(database: &Database) -> Vec<Job> {
    let job = |name, every, run: Run| Job { name, every, run };
    let infractions = &database.infractions;
    vec![
        job(
            "end mutes and bans",
            infractions.removal_job_interval,
            |app| Box::pin(async move { infractions::end_punishments(&app).await }),
        ),
        job(
            "delete old transcripts",
            database.transcripts.cleanup_interval,
            |app| Box::pin(async move { transcripts::clean_up(&app).await }),
        ),
        job(
            "disregard old reports",
            database.reports.expiration_job_interval,
            |app| Box::pin(async move { reports::end_reports(&app).await }),
        ),
        job(
            "delete old runs of custom commands",
            database.bot_errors.cleanup_interval,
            |app| Box::pin(async move { custom_commands::delete_old_runs(&app).await }),
        ),
        job(
            "delete old entries of the error log",
            database.bot_errors.cleanup_interval,
            |app| Box::pin(async move { error_log::clean_up(&app).await }),
        ),
        job(
            "delete old entries of the audit log",
            database.bot_errors.cleanup_interval,
            |app| Box::pin(async move { audit_log::clean_up(&app).await }),
        ),
        job(
            "check message storage",
            database.messages.insert_interval,
            |app| Box::pin(async move { messages::check_storage(&app).await }),
        ),
        job(
            "delete expired messages",
            database.messages.delete_interval,
            |app| Box::pin(async move { messages::delete_expired(&app).await }),
        ),
        job("go on with custom commands", 30_000.0, |app| {
            Box::pin(async move { custom_commands::continue_sessions(&app).await })
        }),
        job("remind reviewers", 60_000.0, |app| {
            Box::pin(async move { reviews::remind_all(&app).await })
        }),
        job("unlock channels", 30_000.0, |app| {
            Box::pin(async move { locks::end_locks(&app).await })
        }),
        job("lower adaptive slowmodes", 5_000.0, |app| {
            Box::pin(async move { slowmode::lower_all(&app).await })
        }),
        job("end lockdowns", 30_000.0, |app| {
            Box::pin(async move { locks::end_lockdowns(&app).await })
        }),
        job("maintain AI Auto Moderation", 60_000.0, |app| {
            Box::pin(async move { app.maintain_detection().await })
        }),
        job("go on with scans", 1_000.0, |app| {
            Box::pin(async move { app.tick_scans().await })
        }),
        job("read members' profiles", 1_000.0, |app| {
            Box::pin(async move { app.tick_accounts().await })
        }),
        job("read custom statuses", 1_000.0, |app| {
            Box::pin(async move { app.tick_statuses().await })
        }),
        job("write the Live page's numbers", 1_000.0, |app| {
            Box::pin(async move {
                app.write_live_numbers(false).await;
                Ok(())
            })
        }),
        job("post about peaks", 10_000.0, |app| {
            Box::pin(async move {
                app.settle_peaks();
                Ok(())
            })
        }),
        job("tell plugin apps about cases", 15_000.0, |app| {
            Box::pin(async move { app.send_plugin_notices().await })
        }),
        job(
            "delete what plugin apps no longer need",
            3_600_000.0,
            |app| Box::pin(async move { app.clean_up_plugins().await }),
        ),
        job("delete evidence files", 600_000.0, |app| {
            Box::pin(async move { infractions::sweep_files(&app).await })
        }),
    ]
}

/// Runs every job for as long as the program runs. A job starts again only once it's done.
pub async fn run_all(app: Arc<App>, database: Database) {
    let mut running = JoinSet::new();
    for job in jobs(&database) {
        let app = Arc::clone(&app);
        let every = Duration::from_millis(job.every as u64);
        running.spawn(async move {
            loop {
                time::sleep(every).await;
                if let Err(failure) = (job.run)(Arc::clone(&app)).await {
                    app.report(
                        &failure,
                        &format!("Couldn't {}.", job.name),
                        Place::default(),
                    );
                }
            }
        });
    }

    running.join_all().await;
}
