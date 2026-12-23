import { captureError, flushObservability } from "@lib/Utils.js";
import { stopJobs } from "./Jobs.js";
import { stopDashboardApi } from "@lib/DashboardApi.js";
import {
	automod,
	client,
	database,
	dashboardRedis,
	gatewayRedis,
	pluginRedis,
	plugins
} from "./Runtime.js";
import { AuditLog } from "@lib/AuditLog.js";
import { BotErrorManager } from "@lib/BotErrors.js";
import { Live } from "@lib/live/Live.js";
import { ContentAnalysisManager } from "@lib/detection/managers/ContentAnalysisManager.js";
import { StatusManager } from "@lib/detection/managers/StatusManager.js";
import { MessageManager } from "@lib/Messages.js";

/**
 * The in-flight shutdown shared by termination requests.
 */
let stopping: Promise<never> | null = null;

/**
 * A fatal termination request takes precedence over a successful signal exit.
 */
let exitStatus = 0;

/**
 * Whether this process has installed its lifecycle handlers.
 */
let registered = false;

/**
 * Registers process termination and fatal-error handling once during startup.
 */
export function registerProcessHandlers(): void {
	if (registered) return;

	registered = true;

	process.once("SIGINT", () => void shutdown(0));
	process.once("SIGTERM", () => void shutdown(0));

	process.on("uncaughtException", error => {
		captureError(error, "An uncaught exception occurred.");
		void shutdown(1);
	});

	process.on("unhandledRejection", error => {
		captureError(error, "An unhandled rejection occurred.");
		void shutdown(1);
	});
}

/**
 * Stops gateway input and background jobs, and closes shared clients.
 *
 * @param exitCode - The process exit status after cleanup.
 * @returns The shared shutdown promise, which exits the process after cleanup.
 */
export function shutdown(exitCode: number): Promise<never> {
	if (exitCode !== 0) exitStatus = exitCode;

	stopping ??= stopRuntime();
	return stopping;
}

/**
 * Completes each cleanup stage even when another stage fails.
 */
async function stopRuntime(): Promise<never> {
	const deadline = setTimeout(() => process.exit(1), 15_000);

	deadline.unref();

	const stages: readonly [string, () => unknown | Promise<unknown>][] = [
		["dashboard", () => stopDashboardApi()],
		["dashboard-redis", () => dashboardRedis?.disconnect()],
		["plugins", () => plugins?.stop()],
		["plugin-redis", () => pluginRedis?.disconnect()],
		["gateway", () => client.destroy()],
		// Live writes to the gateway's Redis, so it goes first. Anything counted after is lost.
		["live", () => Live.stop()],
		["gateway-redis", () => gatewayRedis.disconnect()],
		["jobs", () => stopJobs()],
		["custom-statuses", () => StatusManager.stop()],
		["content-scans", () => ContentAnalysisManager.stop()],
		["message-store", () => MessageManager.close()],
		["automoderation", () => automod.close()],
		["bot-errors", () => BotErrorManager.flush()],
		["audit-log", () => AuditLog.flush()],
		["database", () => database.destroy()]
	];

	for (const [component, stop] of stages) {
		try {
			await stop();
		} catch (error) {
			exitStatus = 1;
			captureError(error, "A shutdown stage failed.", { component });
		}
	}

	try {
		await flushObservability();
	} finally {
		clearTimeout(deadline);
		process.exit(exitStatus);
	}
}
