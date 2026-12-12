import { registerGatewayLogging } from "./Logging.js";
import { env } from "./Env.js";
import { createRelay, createStatuses, flushLogger, log, redis } from "./Runtime.js";
import { checkPresenceIntent } from "./statuses/PresenceIntent.js";

/**
 * The longest a shutdown may take before the process exits anyway, in milliseconds.
 */
const SHUTDOWN_TIMEOUT_MS = 15_000;

/**
 * The in-flight shutdown shared by termination requests.
 */
let stopping: Promise<never> | null = null;

/**
 * The relay, and what reads custom statuses where it does, once started.
 */
let relay: ReturnType<typeof createRelay> | null = null;
let statuses: ReturnType<typeof createStatuses> | null = null;

/**
 * Removes lifecycle listeners and warning timers before relay shutdown.
 */
let stopLogging: (() => void) | null = null;

async function main(): Promise<void> {
	registerProcessHandlers();
	statuses = (await readsStatuses()) ? createStatuses() : null;
	relay = createRelay(statuses);
	stopLogging = registerGatewayLogging({
		relay,
		log,
		asksForPresences: statuses !== null,
		onFatal: () => void shutdown(1)
	});

	// The servers that read statuses are known before any of them loads.
	await statuses?.lists.start();
	await relay.login(env.BOT_TOKEN);

	log.info({ shardCount: env.SHARD_COUNT }, "Gateway relay started.");
}

/**
 * Whether custom statuses are read: switched on, and Discord allows the presence intent. Without
 * it everything else runs as before.
 */
async function readsStatuses(): Promise<boolean> {
	if (!env.GATEWAY_STATUSES) return false;

	const intent = await checkPresenceIntent(env.BOT_TOKEN);

	if (intent === "granted") return true;

	log.warn(
		intent === "missing"
			? "GATEWAY_STATUSES is on, but the application doesn't have the presence intent, so " +
					"custom statuses aren't read. Everything else runs. Restart this relay once " +
					"Discord grants the intent."
			: "GATEWAY_STATUSES is on, but Discord couldn't be asked about the presence intent, " +
					"so custom statuses aren't read. Everything else runs. Restart this relay to " +
					"ask again."
	);

	return false;
}

/**
 * Stops the relay on termination signals and fatal process errors.
 */
function registerProcessHandlers(): void {
	process.once("SIGINT", () => void shutdown(0));
	process.once("SIGTERM", () => void shutdown(0));

	process.on("uncaughtException", error => {
		log.error({ err: error }, "An uncaught exception occurred.");
		void shutdown(1);
	});

	process.on("unhandledRejection", error => {
		log.error({ err: error }, "An unhandled rejection occurred.");
		void shutdown(1);
	});
}

/**
 * Releases shard leases and Redis connections, then exits.
 *
 * @param exitCode The process exit status after cleanup.
 * @returns The shared shutdown promise, which exits the process after cleanup.
 */
function shutdown(exitCode: number): Promise<never> {
	stopping ??= stop(exitCode);
	return stopping;
}

/**
 * Performs shutdown once, bounded by a deadline.
 *
 * @param exitCode The process exit status after cleanup.
 */
async function stop(exitCode: number): Promise<never> {
	const deadline = setTimeout(() => process.exit(1), SHUTDOWN_TIMEOUT_MS);
	deadline.unref();

	stopLogging?.();
	stopLogging = null;

	try {
		await relay?.destroy();
	} catch (error) {
		log.error({ err: error }, "Failed to stop the gateway relay cleanly.");
	}

	await statuses?.lists.stop();
	statuses?.connection.disconnect();
	redis.disconnect();

	// The process exits next, so a logger that cannot flush has nowhere left to report.
	await flushLogger().catch(() => undefined);
	process.exit(exitCode);
}

void main().catch(error => {
	log.error({ err: error }, "The gateway relay failed to start.");
	void shutdown(1);
});
