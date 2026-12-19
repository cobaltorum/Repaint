import {
	GatewayDispatchEvents,
	type GatewayDispatchPayload,
	type GatewaySendPayload
} from "@discordjs/core";
import {
	WebSocketManager as DiscordWebSocketManager,
	WebSocketShardEvents,
	WebSocketShardDestroyRecovery,
	CloseCodes,
	type WebSocketManagerOptions
} from "@discordjs/ws";

import {
	GatewayEvents,
	type Gateway,
	type GatewayContext,
	type GatewayLifecycle
} from "./Types.js";

/**
 * Native WebSocket options. Client supplies REST authentication and the token.
 */
export type WebSocketGatewayOptions = Partial<Omit<WebSocketManagerOptions, "rest" | "token">>;

/**
 * Connects directly to Discord through `@discordjs/ws` and forwards dispatches in arrival order.
 */
export class WebSocketManager implements Gateway {
	/**
	 * Overrides for Discord's WebSocket manager.
	 */
	private readonly _options: WebSocketGatewayOptions;

	/**
	 * The active Discord manager, or null while the adapter is stopped.
	 */
	public manager: DiscordWebSocketManager | null = null;

	/**
	 * Configures a direct gateway without opening connections until login.
	 *
	 * @param options Overrides for Discord's WebSocket manager.
	 */
	public constructor(options: WebSocketGatewayOptions = {}) {
		this._options = options;
	}

	/**
	 * Connects Discord shards and forwards their dispatches without an asynchronous reorder step.
	 *
	 * @param context The owning client or relay's gateway callbacks.
	 * @throws Error If no intents were configured, or Discord rejects the connection.
	 */
	public async connect(context: GatewayContext): Promise<void> {
		if (this.manager) throw new Error("This WebSocket gateway is already connected.");

		const intents = this._options.intents ?? context.intents;
		if (intents === undefined) {
			throw new Error("Configure gateway intents before connecting directly to Discord.");
		}

		const manager = new DiscordWebSocketManager({
			rest: context.rest,
			shardIds: context.shardIds,
			shardCount: context.shardCount,
			...this._options,
			intents
		});
		this.manager = manager;

		try {
			manager.setToken(context.token);

			const shardIds = await manager.getShardIds();
			const shardCount = await manager.getShardCount();
			await context.configure({ shardIds, shardCount });

			this._attachListeners(manager, context);

			for (const shardId of shardIds) {
				context.event({ type: GatewayEvents.GatewaySyncStart, shardId });
			}

			if (this.manager !== manager) {
				throw new Error("WebSocket gateway startup was cancelled.");
			}

			await manager.connect();
		} catch (error) {
			await this.destroy();
			throw error;
		}
	}

	/**
	 * Forwards a gateway command to the selected Discord shard.
	 *
	 * @param shardId The owning Discord shard.
	 * @param payload The application gateway command.
	 */
	public async send(shardId: number, payload: GatewaySendPayload): Promise<void> {
		if (!this.manager) throw new Error("The WebSocket gateway is not connected.");

		await this.manager.send(shardId, payload);
	}

	/**
	 * Closes the owned Discord connections.
	 */
	/**
	 * Closes one shard and identifies again, so Discord starts a new session and resends the
	 * shard's full state. Other shards keep their sessions.
	 *
	 * @param shardId The shard to reconnect.
	 * @throws Error If the gateway is disconnected, or its sharding strategy runs shards elsewhere.
	 */
	public async reconnect(shardId: number): Promise<void> {
		if (!this.manager) throw new Error("The WebSocket gateway is not connected.");

		// @discordjs/ws only destroys every shard at once. The in-process strategy keeps its
		// shards in a public-at-runtime collection, which is the only per-shard handle it has.
		const strategy = (this.manager as unknown as { strategy?: { shards?: unknown } })
			.strategy;
		const shards = strategy?.shards;
		const shard = shards instanceof Map ? (shards.get(shardId) as unknown) : undefined;

		if (!isDestroyableShard(shard)) {
			throw new Error("This sharding strategy cannot reconnect one shard.");
		}

		await shard.destroy({
			reason: "A worker requested a new session.",
			recover: WebSocketShardDestroyRecovery.Reconnect
		});
	}

	public async destroy(): Promise<void> {
		const manager = this.manager;
		this.manager = null;

		await manager?.destroy();
	}

	/**
	 * Translates Discord manager events into gateway callbacks.
	 *
	 * @param manager The manager whose events are forwarded while it remains active.
	 * @param context The owning client or relay's gateway callbacks.
	 */
	private _attachListeners(manager: DiscordWebSocketManager, context: GatewayContext): void {
		const isActive = (): boolean => this.manager === manager;
		const resumeCauses = new Map<number, string>();
		const heartbeatTimes = new Map<number, number>();
		const dispatchTimes = new Map<number, number>();

		manager.on(WebSocketShardEvents.Debug, (message, shardId) => {
			if (!isActive()) return;

			/*
			 * @discordjs/ws exposes local close reasons only through this diagnostic.
			 * Recognize its current format, and leave unknown formats unclassified.
			 */
			if (message.startsWith("Destroying shard\n") && /^\s*Code: 4200$/m.test(message)) {
				const reason = /^\s*Reason: (.+)$/m.exec(message)?.[1];
				if (reason) resumeCauses.set(shardId, reason);
			}
			context.debug(message);
		});

		manager.on(WebSocketShardEvents.Hello, shardId => {
			if (!isActive()) return;
			resumeCauses.delete(shardId);
			heartbeatTimes.delete(shardId);
			dispatchTimes.delete(shardId);
			context.event({ type: GatewayEvents.GatewayConnect, shardId });
		});

		manager.on(WebSocketShardEvents.Closed, (code, shardId) => {
			if (!isActive()) return;

			const details = WebSocketManager._describeClose(code, resumeCauses.get(shardId));
			resumeCauses.delete(shardId);
			const heartbeat = heartbeatTimes.get(shardId);
			const dispatch = dispatchTimes.get(shardId);
			const now = performance.now();

			context.event({
				type: GatewayEvents.GatewayDisconnect,
				shardId,
				...details,
				lastHeartbeatAckAgoMs:
					heartbeat === undefined ? undefined : Math.round(now - heartbeat),
				lastDispatchAgoMs:
					dispatch === undefined ? undefined : Math.round(now - dispatch)
			});

			context.event({ type: GatewayEvents.GatewaySyncStart, shardId });
		});

		manager.on(WebSocketShardEvents.Error, (error, shardId) => {
			if (!isActive()) return;
			context.event({ type: GatewayEvents.GatewayError, shardId, error });
		});

		manager.on(WebSocketShardEvents.HeartbeatComplete, ({ latency }, shardId) => {
			if (!isActive()) return;
			heartbeatTimes.set(shardId, performance.now());
			context.heartbeat({ latency, shardId });
		});

		manager.on(WebSocketShardEvents.Dispatch, (packet, shardId) => {
			if (!isActive()) return;

			dispatchTimes.set(shardId, performance.now());
			context.dispatch({ packet, shardId });
			reportHandshake(packet, shardId, context);
		});
	}
	/**
	 * Explains known close codes without attributing an unknown socket loss to Discord.
	 *
	 * @param code The close code reported by the WebSocket library.
	 * @param localReason A local resume reason captured before the socket closed.
	 * @returns Structured cause and recovery information safe to forward to workers.
	 */
	private static _describeClose(
		code: number,
		localReason?: string
	): Pick<GatewayLifecycle, "closeCode" | "cause" | "reason" | "recovery"> {
		if (code === CloseCodes.Resuming) {
			switch (localReason) {
				case "Told to reconnect by Discord":
					return {
						closeCode: code,
						cause: "discord_reconnect",
						recovery: "resume",
						reason: "Discord requested a gateway reconnect; attempting to resume the existing session."
					};
				case "Zombie connection":
					return {
						closeCode: code,
						cause: "heartbeat_timeout",
						recovery: "resume",
						reason: "The previous heartbeat was not acknowledged before the next heartbeat; replacing the unresponsive connection and attempting to resume."
					};
				default:
					return {
						closeCode: code,
						cause: "resume_requested",
						recovery: "resume",
						reason: "The gateway library initiated a session resume, but did not expose a recognized reason."
					};
			}
		}

		const reasons: Record<
			number,
			{ cause: string; reason: string; recovery: GatewayLifecycle["recovery"] }
		> = {
			1000: {
				cause: "normal_close",
				recovery: "identify",
				reason: "The WebSocket closed normally; the gateway library will open a new session."
			},
			1006: {
				cause: "abrupt_close",
				recovery: "unknown",
				reason: "The WebSocket ended without a close handshake. The underlying network or remote cause is unknown; the gateway library will attempt recovery."
			},
			4000: {
				cause: "discord_error",
				recovery: "resume",
				reason: "Discord closed the gateway with an unspecified server error; attempting to resume."
			},
			4001: {
				cause: "invalid_opcode",
				recovery: "resume",
				reason: "Discord rejected an unknown gateway opcode sent by the client; attempting to resume. Check outbound gateway commands."
			},
			4002: {
				cause: "invalid_payload",
				recovery: "resume",
				reason: "Discord could not decode an outbound gateway payload; attempting to resume. Check outbound gateway commands."
			},
			4003: {
				cause: "not_authenticated",
				recovery: "identify",
				reason: "Discord received a gateway command before authentication; opening a new session."
			},
			4004: {
				cause: "authentication_failed",
				recovery: "none",
				reason: "Discord rejected the bot token. Automatic recovery cannot authenticate; check the configured token."
			},
			4005: {
				cause: "already_authenticated",
				recovery: "identify",
				reason: "Discord received a second authentication request on an authenticated connection; opening a new session."
			},
			4007: {
				cause: "invalid_sequence",
				recovery: "identify",
				reason: "Discord rejected the resume sequence; the previous session cannot be resumed and a new session is required."
			},
			4008: {
				cause: "gateway_rate_limit",
				recovery: "identify",
				reason: "Discord disconnected the client for sending gateway commands too quickly; opening a new session. Reduce outbound gateway command frequency."
			},
			4009: {
				cause: "session_expired",
				recovery: "resume",
				reason: "Discord reported that the session timed out; the gateway library will attempt a resume. A new session may be required if Discord rejects it."
			},
			4010: {
				cause: "invalid_shard",
				recovery: "none",
				reason: "Discord rejected the shard configuration. Check shard IDs and total shard count."
			},
			4011: {
				cause: "sharding_required",
				recovery: "none",
				reason: "Discord requires more gateway shards for this application. Increase the total shard count."
			},
			4012: {
				cause: "invalid_gateway_version",
				recovery: "none",
				reason: "Discord rejected the gateway API version. Update the gateway client configuration or dependency."
			},
			4013: {
				cause: "invalid_intents",
				recovery: "none",
				reason: "Discord rejected the gateway intent bitfield. Check the configured intents."
			},
			4014: {
				cause: "disallowed_intents",
				recovery: "none",
				reason: "Discord rejected an unauthorized privileged intent. Enable or obtain approval for that intent in the Developer Portal, or remove it."
			}
		};

		const details = reasons[code] ?? {
			cause: "unknown_close",
			recovery: "unknown",
			reason: "The WebSocket closed with an unrecognized code. No more specific cause was exposed; gateway recovery will be attempted."
		};
		return { closeCode: code, ...details };
	}
}

/**
 * Reports shard synchronization once Discord completes an identify or resume handshake.
 *
 * @param packet The dispatch just applied by the owner.
 * @param shardId The shard that produced the dispatch.
 * @param context The owning client or relay's gateway callbacks.
 */
function reportHandshake(
	packet: GatewayDispatchPayload,
	shardId: number,
	context: GatewayContext
): void {
	switch (packet.t) {
		case GatewayDispatchEvents.Ready:
			context.event({ type: GatewayEvents.ShardReady, shardId });
			break;
		case GatewayDispatchEvents.Resumed:
			context.event({ type: GatewayEvents.ShardResume, shardId });
			break;
		default:
			return;
	}

	context.event({ type: GatewayEvents.GatewaySyncComplete, shardId });
}

/**
 * A @discordjs/ws shard that can be closed with a recovery mode.
 */
interface DestroyableShard {
	destroy(options: { reason: string; recover: WebSocketShardDestroyRecovery }): Promise<void>;
}

function isDestroyableShard(value: unknown): value is DestroyableShard {
	return (
		typeof value === "object" &&
		value !== null &&
		typeof (value as { destroy?: unknown }).destroy === "function"
	);
}
