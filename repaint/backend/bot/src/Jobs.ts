import { startIntervalJob, IntervalJob, captureError } from "@lib/Utils.js";
import { processRemovalJobs } from "@lib/infractions/Punishments.js";
import { MediaEvidence } from "@lib/infractions/MediaEvidence.js";
import { deleteExpiredRuns, processCustomCommandSessions } from "@lib/custom-commands/Runs.js";
import { processReviewReminders } from "@lib/Reviews.js";
import { AuditLog } from "@lib/AuditLog.js";
import { AdaptiveSlowmodeManager } from "@lib/AdaptiveSlowmode.js";
import { BotErrorManager } from "@lib/BotErrors.js";
import { ConfigManager } from "@config/ConfigManager.js";
import { DetectionManager } from "@lib/detection/managers/DetectionManager.js";
import { MessageManager } from "@lib/Messages.js";
import { AccountManager } from "@lib/detection/managers/AccountManager.js";
import { StatusManager } from "@lib/detection/managers/StatusManager.js";
import { PluginManager } from "@lib/plugins/Plugins.js";
import { PeakManager, RiskManager } from "@lib/detection/managers/RiskManager.js";
import { TranscriptManager } from "@lib/Transcripts.js";
import { MessageReportManager } from "@lib/reports/MessageReports.js";
import Lockdown from "@root/commands/Lockdown.js";
import Unlock from "@root/commands/Unlock.js";

/**
 * The delay between checks for timed locks and lockdowns that have ended, in milliseconds.
 */
const LOCK_EXPIRATION_INTERVAL_MS = 30_000;

/**
 * The delay between checks for review reminders that are due, in milliseconds.
 */
const REVIEW_REMINDER_INTERVAL_MS = 60_000;

/**
 * The delay between checks for expired detection signals and cases, detection data past
 * retention, and full detection storage, in milliseconds.
 */
const DETECTION_MAINTENANCE_INTERVAL_MS = 60_000;

/**
 * How often active peaks are ended, scanning's gate looked at, and old message texts dropped, in
 * milliseconds.
 */
const PEAK_INTERVAL_MS = 10_000;

/**
 * How often a page of a member list is read for account fingerprints, in milliseconds.
 */
const ACCOUNT_INTERVAL_MS = 1_000;

/**
 * The delay between checks for files in evidence channels whose evidence was deleted, in
 * milliseconds.
 */
const EVIDENCE_FILES_INTERVAL_MS = 600_000;

/**
 * Periodic work owned by this worker's lifecycle.
 */
const jobs: IntervalJob[] = [];

/**
 * Starts background jobs once, after the worker is ready.
 */
export function startJobs(): void {
	if (jobs.length) return;

	const config = ConfigManager.global.database;

	void AdaptiveSlowmodeManager.start().catch((error: unknown) => {
		captureError(error, "Load adaptive slowmodes raised before a restart.");
	});

	jobs.push(
		startIntervalJob({
			monitorSlug: "bot_error_cleanup",
			interval: config.bot_errors.cleanup_interval,
			onTick: () => BotErrorManager.cleanup()
		}),
		startIntervalJob({
			monitorSlug: "transcript_cleanup",
			interval: config.transcripts.cleanup_interval,
			onTick: () => TranscriptManager.cleanup()
		}),
		startIntervalJob({
			monitorSlug: "detection_accounts",
			interval: ACCOUNT_INTERVAL_MS,
			onTick: async () => {
				await Promise.all([AccountManager.tick(), StatusManager.tick()]);
			}
		}),
		startIntervalJob({
			monitorSlug: "plugin_notices",
			interval: 15_000,
			onTick: () => PluginManager.deliver()
		}),
		startIntervalJob({
			monitorSlug: "plugin_cleanup",
			interval: 3_600_000,
			onTick: () => PluginManager.prune()
		}),
		startIntervalJob({
			monitorSlug: "detection_peaks",
			interval: PEAK_INTERVAL_MS,
			onTick: async () => {
				RiskManager.sweep(Date.now());
				PeakManager.tick();
			}
		}),
		startIntervalJob({
			monitorSlug: "message_storage",
			interval: config.messages.insert_interval,
			onTick: () => MessageManager.checkStorage()
		}),
		startIntervalJob({
			monitorSlug: "message_cleanup",
			interval: config.messages.delete_interval,
			onTick: () => MessageManager.deleteExpiredMessages()
		}),
		startIntervalJob({
			monitorSlug: "infraction_removals",
			interval: config.infractions.removal_job_interval,
			onTick: () => processRemovalJobs()
		}),
		startIntervalJob({
			monitorSlug: "evidence_files",
			interval: EVIDENCE_FILES_INTERVAL_MS,
			onTick: () => MediaEvidence.sweep()
		}),
		startIntervalJob({
			monitorSlug: "audit_log_cleanup",
			interval: config.bot_errors.cleanup_interval,
			onTick: () => AuditLog.cleanup()
		}),
		startIntervalJob({
			monitorSlug: "custom_command_run_cleanup",
			interval: config.bot_errors.cleanup_interval,
			onTick: () => deleteExpiredRuns()
		}),
		startIntervalJob({
			monitorSlug: "custom_command_sessions",
			interval: 30_000,
			onTick: () => processCustomCommandSessions()
		}),
		startIntervalJob({
			monitorSlug: "report_expirations",
			interval: config.reports.expiration_job_interval,
			onTick: () => MessageReportManager.processExpirations()
		}),
		startIntervalJob({
			monitorSlug: "review_reminders",
			interval: REVIEW_REMINDER_INTERVAL_MS,
			onTick: () => processReviewReminders()
		}),
		startIntervalJob({
			monitorSlug: "detection_maintenance",
			interval: DETECTION_MAINTENANCE_INTERVAL_MS,
			onTick: () => DetectionManager.maintain()
		}),
		startIntervalJob({
			monitorSlug: "lock_expirations",
			interval: LOCK_EXPIRATION_INTERVAL_MS,
			onTick: () => Unlock.processExpirations()
		}),
		startIntervalJob({
			monitorSlug: "lockdown_expirations",
			interval: LOCK_EXPIRATION_INTERVAL_MS,
			onTick: () => Lockdown.processExpirations()
		})
	);
}

/**
 * Stops future job ticks and waits for active ticks before connections close.
 */
export async function stopJobs(): Promise<void> {
	const stopping = jobs.splice(0);

	await Promise.all(stopping.map(job => job.stop()));
}
