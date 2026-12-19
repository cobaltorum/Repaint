import type { GatewayDispatchPayload, GatewaySendPayload } from "@discordjs/core";
import type { REST } from "@discordjs/rest";

import type { GatewayState } from "./State.js";

/**
 * Lifecycle notifications shared by direct and external gateway sources.
 */
export const GatewayEvents = {
	GatewayConnect: "GATEWAY_CONNECT",
	GatewayDisconnect: "GATEWAY_DISCONNECT",
	GatewaySyncStart: "GATEWAY_SYNC_START",
	GatewaySyncComplete: "GATEWAY_SYNC_COMPLETE",
	GatewayGap: "GATEWAY_GAP",
	GatewayError: "GATEWAY_ERROR",
	ShardReady: "SHARD_READY",
	ShardResume: "SHARD_RESUME"
} as const;

/**
 * A lifecycle notification name.
 */
export type GatewayEventType = (typeof GatewayEvents)[keyof typeof GatewayEvents];

/**
 * Transport and synchronization information for one shard, or the whole connection.
 */
export interface GatewayLifecycle {
	/**
	 * The lifecycle event being reported.
	 */
	type: GatewayEventType;

	/**
	 * The affected shard, or null for a transport-wide notification.
	 */
	shardId: number | null;

	/**
	 * A human-readable explanation, when the transition needs context.
	 */
	reason?: string;

	/**
	 * A stable cause identifier, when the upstream transport can identify it.
	 */
	cause?: string;

	/**
	 * The WebSocket close code, including library-internal resume codes.
	 */
	closeCode?: number;

	/**
	 * The recovery selected by the upstream gateway library, or unknown when not exposed.
	 */
	recovery?: "resume" | "identify" | "none" | "unknown";

	/**
	 * Milliseconds since the last acknowledged heartbeat on this connection.
	 */
	lastHeartbeatAckAgoMs?: number;

	/**
	 * Milliseconds since the last dispatch received on this connection.
	 */
	lastDispatchAgoMs?: number;

	/**
	 * The original failure, when one caused the transition.
	 */
	error?: unknown;
}

/**
 * The shards a gateway delivers to its owner.
 */
export interface ShardAssignment {
	/**
	 * The shards owned by the consumer.
	 */
	shardIds: number[];

	/**
	 * The application's total Discord shard count.
	 */
	shardCount: number;
}

/**
 * One Discord dispatch handed to a gateway owner.
 */
export interface GatewayDispatch {
	/**
	 * The original Discord gateway dispatch.
	 */
	packet: GatewayDispatchPayload;

	/**
	 * The Discord shard that produced this dispatch.
	 */
	shardId: number;

	/**
	 * Whether the dispatch is historical synchronization that must not emit application events.
	 *
	 * @default false
	 */
	replay?: boolean;
}

/**
 * An upstream Discord heartbeat measurement.
 */
export interface GatewayHeartbeat {
	/**
	 * The measured shard.
	 */
	shardId: number;

	/**
	 * The Discord heartbeat round trip, in milliseconds.
	 */
	latency: number;
}

/**
 * An ordered Discord dispatch. Epochs change on identification, not on resume.
 */
export interface GatewayEnvelope {
	/**
	 * The version of Client's external gateway protocol.
	 */
	version: 1;

	/**
	 * The Discord shard that produced this dispatch.
	 */
	shardId: number;

	/**
	 * A unique identifier for this shard's Discord session generation.
	 */
	epoch: string;

	/**
	 * The Discord dispatch sequence within the session.
	 */
	sequence: number;

	/**
	 * The sequence of the dispatch published before this one, present only where the relay left
	 * some out between them. Without it, the one before is `sequence - 1`.
	 */
	previous?: number;

	/**
	 * The original Discord gateway dispatch.
	 */
	packet: GatewayDispatchPayload;
}

/**
 * A consistent cache image and the exact delivery boundary it represents.
 */
export interface GatewayCheckpoint {
	/**
	 * The version of the serialized checkpoint contract.
	 */
	version: 1;

	/**
	 * The shard whose state is included.
	 */
	shardId: number;

	/**
	 * The total number of Discord shards in this application.
	 */
	shardCount: number;

	/**
	 * The session generation represented by this checkpoint.
	 */
	epoch: string;

	/**
	 * The last dispatch already applied to the state image.
	 */
	sequence: number;

	/**
	 * The native serialized structures retained by the relay.
	 */
	state: GatewayState;

	/**
	 * The corresponding stream entry, when the transport retains a stream.
	 */
	streamId?: string;
}

/**
 * One shard and the application's total shard count, which together decide guild ownership.
 */
export interface ShardScope {
	/**
	 * The shard.
	 */
	shardId: number;

	/**
	 * The total number of Discord shards in this application.
	 */
	shardCount: number;
}

/**
 * Services supplied by Client or a relay when a gateway starts.
 */
export interface GatewayContext {
	/**
	 * The REST client used to discover Discord gateway metadata.
	 */
	rest: REST;

	/**
	 * The Discord token. Redis transports never publish this value.
	 */
	token: string;

	/**
	 * The intents to use when opening a direct Discord connection, or undefined when the owner
	 * did not configure any. Direct gateways reject a missing value rather than assuming none.
	 */
	intents?: number;

	/**
	 * Explicit or process-manager-assigned shard IDs.
	 */
	shardIds?: number[];

	/**
	 * The configured total Discord shard count.
	 */
	shardCount?: number;

	/**
	 * Declares shard ownership before any state or dispatch reaches the consumer.
	 */
	configure(assignment: ShardAssignment): void | Promise<void>;

	/**
	 * Applies a dispatch synchronously. Replay updates state without application events.
	 */
	dispatch(data: GatewayDispatch): void;

	/**
	 * Replaces one shard's retained state without emitting historical events.
	 */
	restore(checkpoint: GatewayCheckpoint): void;

	/**
	 * Captures one shard's retained state at the current dispatch boundary. Gateways that save
	 * their own checkpoints call this; a relay's upstream never does.
	 */
	capture?(shard: ShardScope): GatewayState;

	/**
	 * Discards one shard's retained state before it is rebuilt from a new session's dispatches.
	 */
	evict?(shard: ShardScope): void;

	/**
	 * Reports connection health and synchronization transitions.
	 */
	event(event: GatewayLifecycle): void;

	/**
	 * Records the upstream Discord heartbeat latency separately from broker latency.
	 */
	heartbeat(data: GatewayHeartbeat): void;

	/**
	 * Receives optional transport diagnostics.
	 */
	debug(message: string): void;
}

/**
 * Replaceable gateway input and outbound gateway command transport.
 */
export interface Gateway {
	/**
	 * Starts delivery using the supplied context. An instance has one owner at a time.
	 */
	connect(context: GatewayContext): Promise<void>;

	/**
	 * Sends an application gateway command to its owning Discord shard.
	 */
	send(shardId: number, payload: GatewaySendPayload): Promise<void>;

	/**
	 * Stops delivery and releases only connections owned by this adapter.
	 */
	destroy(): Promise<void>;

	/**
	 * Replaces one shard's Discord session with a new one, so Discord resends its full state.
	 */
	reconnect?(shardId: number): Promise<void>;
}
