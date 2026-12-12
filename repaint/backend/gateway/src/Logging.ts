import { Events, GatewayEvents, type GatewayLifecycle } from "@repaint/discord-core";
import type { GatewayRelay } from "@repaint/discord-core/redis";
import type { Logger } from "pino";

/**
 * Warn when a shard has not recovered within ten seconds.
 */
const RECOVERY_WARNING_MS = 10_000;

/**
 * Count repeated disconnects within five minutes instead of treating each as isolated.
 */
const RECONNECT_WINDOW_MS = 5 * 60_000;

/**
 * An outstanding shard recovery and its latest connection diagnostics.
 */
interface ShardRecovery {
	/**
	 * Monotonic time of the first disconnect in this recovery attempt.
	 */
	startedAt: number;

	/**
	 * Number of closures before the shard completed its handshake.
	 */
	attempts: number;

	/**
	 * The latest close event, including its known cause and recovery strategy.
	 */
	event: GatewayLifecycle;

	/**
	 * One warning timer, cleared on recovery or service shutdown.
	 */
	timer: ReturnType<typeof setTimeout>;
}

/**
 * Logs causes and completed recovery, escalating repeated or prolonged disconnects.
 *
 * @param data The relay, console logger, and service-level fatal error callback.
 * @returns Cleanup that removes listeners and cancels recovery warnings.
 */
export function registerGatewayLogging(data: {
	/**
	 * The upstream relay whose lifecycle is observed.
	 */
	relay: GatewayRelay;

	/**
	 * The service's structured logger.
	 */
	log: Logger;

	/**
	 * Whether the relay asks for the privileged presence intent.
	 */
	asksForPresences?: boolean;

	/**
	 * Stops the service after a transport-wide relay failure.
	 */
	onFatal: () => void;
}): () => void {
	const { relay, log } = data;
	const recovering = new Map<number, ShardRecovery>();
	const disconnects = new Map<number, number[]>();

	/**
	 * Records known causes immediately without guessing who closed an abnormal socket.
	 */
	function onDisconnect(event: GatewayLifecycle): void {
		if (event.shardId === null) {
			log.warn(
				{ reason: event.reason, cause: event.cause },
				"The gateway transport disconnected; shard delivery is unavailable."
			);
			return;
		}

		const shardId = event.shardId;
		const now = performance.now();

		// Discord closes with 4014 for an intent the application isn't allowed.
		if (event.closeCode === 4014)
			log.error(
				`Discord refused the intents the relay asked for. Check that the application has ` +
					`the server members and message content intents in Discord's Developer Portal${ 
					data.asksForPresences
						? ". The presence intent was allowed when asked; set GATEWAY_STATUSES to " +
							"false if it has since been taken away."
						: "."}`
			);
		const recent = (disconnects.get(shardId) ?? []).filter(
			time => now - time < RECONNECT_WINDOW_MS
		);
		recent.push(now);
		disconnects.set(shardId, recent);

		let recovery = recovering.get(shardId);
		if (recovery) {
			recovery.attempts++;
			recovery.event = event;
		} else if (event.recovery !== "none") {
			const timer = setTimeout(() => {
				const current = recovering.get(shardId);
				if (!current) return;

				log.warn(
					{
						...closeDetails(current.event),
						disconnectedForMs: Math.round(performance.now() - current.startedAt),
						attempts: current.attempts
					},
					"The shard has not recovered after ten seconds; gateway delivery remains interrupted."
				);
			}, RECOVERY_WARNING_MS);
			timer.unref();
			recovery = { startedAt: now, attempts: 1, event, timer };
			recovering.set(shardId, recovery);
		}

		const fields = {
			...closeDetails(event),
			recentDisconnects: recent.length,
			attempts: recovery?.attempts ?? 1
		};
		const message =
			event.reason ??
			"The gateway connection closed without an exposed reason; check the close code and subsequent recovery result.";

		if (event.recovery === "none") {
			if (recovery) clearTimeout(recovery.timer);
			recovering.delete(shardId);
			log.error(fields, message);
		} else if (recent.length >= 3) {
			log.warn(
				fields,
				`${message} This shard has disconnected ${recent.length} times in five minutes.`
			);
		} else if (
			event.cause === "discord_reconnect" ||
			event.cause === "resume_requested" ||
			event.cause === "normal_close"
		) {
			log.info(fields, message);
		} else {
			log.warn(fields, message);
		}
	}

	/**
	 * Ends recovery and distinguishes a resumed session from a fresh identification.
	 */
	function onHandshake(event: GatewayLifecycle): void {
		const recovery = event.shardId === null ? undefined : recovering.get(event.shardId);
		if (recovery) {
			clearTimeout(recovery.timer);
			recovering.delete(event.shardId!);
		}

		const fields = {
			...closeDetails(recovery?.event ?? event),
			recovery: event.type === GatewayEvents.ShardResume ? "resume" : "identify",
			disconnectedForMs: recovery
				? Math.round(performance.now() - recovery.startedAt)
				: undefined,
			attempts: recovery?.attempts
		};

		if (event.type === GatewayEvents.ShardResume) {
			log.info(fields, "Shard session resumed; Discord finished replaying missed events.");
		} else if (recovery) {
			log.warn(
				fields,
				"The shard reconnected with a new Discord session; the previous session was not resumed."
			);
		} else {
			log.info(fields, "Shard authenticated and opened a new Discord session.");
		}
	}

	/**
	 * Keeps recoverable socket errors separate from fatal relay publication failures.
	 */
	function onError(event: GatewayLifecycle): void {
		if (event.shardId !== null) {
			log.warn(
				{ err: event.error, shardId: event.shardId, reason: event.reason },
				"The shard's gateway connection reported an error; see the error details and subsequent recovery result."
			);
			return;
		}

		log.error(
			{ err: event.error, reason: event.reason },
			"The relay stopped forwarding gateway events; shutting down so the service supervisor can restart it."
		);
		data.onFatal();
	}

	/**
	 * Leaves verbose library diagnostics available at debug level.
	 */
	function onDebug(message: string): void {
		log.debug(message);
	}

	relay.on(GatewayEvents.GatewayDisconnect, onDisconnect);
	relay.on(GatewayEvents.ShardReady, onHandshake);
	relay.on(GatewayEvents.ShardResume, onHandshake);
	relay.on(GatewayEvents.GatewayError, onError);
	relay.on(Events.Debug, onDebug);

	return () => {
		for (const recovery of recovering.values()) clearTimeout(recovery.timer);
		recovering.clear();
		disconnects.clear();
		relay.off(GatewayEvents.GatewayDisconnect, onDisconnect);
		relay.off(GatewayEvents.ShardReady, onHandshake);
		relay.off(GatewayEvents.ShardResume, onHandshake);
		relay.off(GatewayEvents.GatewayError, onError);
		relay.off(Events.Debug, onDebug);
	};
}

/**
 * Selects structured connection diagnostics without copying arbitrary upstream data into logs.
 *
 * @param event The connection transition being explained.
 * @returns The shard, cause, close code, recovery strategy, and recent traffic ages.
 */
function closeDetails(event: GatewayLifecycle) {
	return {
		shardId: event.shardId,
		cause: event.cause,
		closeCode: event.closeCode,
		recovery: event.recovery,
		disconnectReason: event.reason,
		lastHeartbeatAckAgoMs: event.lastHeartbeatAckAgoMs,
		lastDispatchAgoMs: event.lastDispatchAgoMs
	};
}
