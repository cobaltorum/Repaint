import { createConnection, Socket } from "node:net";
import { GuildMessage } from "@repaint/discord-core";
import { AutomodAction, AutomodNameAction } from "@repaint/config";
import { decode, encode } from "@msgpack/msgpack";
import { DeepReadonly } from "@config/ConfigManager.js";

/**
 * An automod action as held by an immutable guild configuration snapshot.
 */
export type ConfiguredAutomodAction = DeepReadonly<AutomodAction | AutomodNameAction>;

/**
 * One trigger that matched a guild message.
 */
export interface AutomodTriggerMatch {
	/**
	 * The configured trigger type.
	 */
	readonly type: string;

	/**
	 * A short description of what matched.
	 */
	readonly value: string;
}

/**
 * One automod rule that matched a guild message.
 */
export interface AutomodRuleMatch {
	/**
	 * The stable rule identifier.
	 */
	readonly ruleId: string;

	/**
	 * The dashboard-facing rule name.
	 */
	readonly ruleName: string;

	/**
	 * The original message.
	 */
	readonly message: GuildMessage;

	/**
	 * The triggers that matched.
	 */
	readonly triggers: readonly AutomodTriggerMatch[];

	/**
	 * The ordered actions configured for the rule.
	 */
	readonly actions: readonly ConfiguredAutomodAction[];

	/**
	 * Whether later rules should be skipped after this match.
	 */
	readonly stopProcessing: boolean;
}

/**
 * The outcome of processing one message through automod.
 */
export interface AutomodResult {
	/**
	 * Every rule that executed.
	 */
	readonly matches: readonly AutomodRuleMatch[];

	/**
	 * Whether an action deleted the source message.
	 */
	readonly deleted: boolean;

	/**
	 * Whether the message must not continue into passive or command processing.
	 */
	readonly blocked: boolean;
}

/**
 * Confirmed matches and rules that encountered a bounded inspection failure.
 */
export interface AutomodInspectionResult {
	/**
	 * Rules whose conditions were conclusively satisfied.
	 */
	readonly matches: readonly AutomodRuleMatch[];

	/**
	 * Stable rule identifiers with at least one incomplete trigger evaluation.
	 */
	readonly limitedRuleIds: readonly string[];
}

const UpsertOperation = 1;
const DeleteOperation = 2;
const InspectOperation = 3;
const PingOperation = 4;
const StatsOperation = 5;

const UpsertResponse = 129;
const DeleteResponse = 130;
const InspectResponse = 131;
const PongResponse = 132;
const StatsResponse = 133;
const ErrorResponse = 255;

const ConfigMissError = 2;
const MaximumFrameSize = 32 * 1024 * 1024;
const RequestTimeout = Number(process.env.AUTOMOD_REQUEST_TIMEOUT_MS ?? 1_000);
const CompilationTimeout = 30_000;
const ReconnectDelay = 1_000;
const MaximumPendingRequests = 4_096;

interface AutomodInspectionInput {
	/**
	 * The message's textual content.
	 */
	content: string;

	/**
	 * The message author's Discord ID.
	 */
	authorId: string;

	/**
	 * The guild in which the message was created.
	 */
	guildId: string;

	/**
	 * The channel in which the message was created.
	 */
	channelId: string;

	/**
	 * The parent channel or category ID, when one exists.
	 */
	parentChannelId: string | null;

	/**
	 * The message author's guild role IDs.
	 */
	roleIds: readonly string[];

	/**
	 * Whether the message author has the Administrator permission.
	 */
	administrator: boolean;

	/**
	 * Whether the message was authored by a bot user.
	 */
	authorBot: boolean;

	/**
	 * Whether the message was authored through a webhook.
	 */
	webhook: boolean;

	/**
	 * The number of unique users mentioned by the message.
	 */
	mentionCount: number;

	/**
	 * The number of roles mentioned by the message.
	 */
	roleMentionCount: number;

	/**
	 * Whether the message mentions everyone or here.
	 */
	mentionEveryone: boolean;

	/**
	 * The number of attachments carried by the message.
	 */
	attachmentCount: number;

	/**
	 * The number of embeds carried by the message.
	 */
	embedCount: number;

	/**
	 * The Unix time at which inspection began.
	 */
	timestamp: number;

	/**
	 * Whether this inspection updates existing content without adding a new spam event.
	 */
	isEdit?: boolean;
}

interface AutomodNativeMatch {
	/**
	 * The matched rule's index in the original configuration.
	 */
	ruleIndex: number;

	/**
	 * The indexes of the rule triggers that matched.
	 */
	triggerIndexes: readonly number[];

	/**
	 * The display values produced by the matched triggers.
	 */
	triggerValues: readonly string[];
}

interface AutomodNativeInspection {
	/**
	 * Conclusively matched rules; incomplete conditions never create a match.
	 */
	readonly matches: AutomodNativeMatch[];

	/**
	 * Original rule indexes with a trigger that exhausted its matching work budget.
	 */
	readonly limitedRuleIndexes: readonly number[];
}

interface AutomodInspectionData {
	/**
	 * The Discord guild ID.
	 */
	readonly guildId: string;

	/**
	 * The expected configuration revision.
	 */
	readonly revision: string;

	/**
	 * The serialized configuration used to recover from a service restart.
	 */
	readonly config: string;

	/**
	 * The compact message data required by automod.
	 */
	readonly message: AutomodInspectionInput;
}

/**
 * A point-in-time snapshot of the native automod service.
 */
export interface AutomodServiceStats {
	/**
	 * The number of messages successfully inspected since process start.
	 */
	readonly inspectedMessages: number;

	/**
	 * The number of native rule matches returned since process start.
	 */
	readonly matchedRules: number;

	/**
	 * The number of inspections that failed, expired, or included an incomplete trigger.
	 */
	readonly failedInspections: number;

	/**
	 * The number of operations rejected by guild or worker queue limits.
	 */
	readonly rejectedOperations: number;

	/**
	 * The number of guild configurations currently loaded by the service.
	 */
	readonly loadedGuilds: number;

	/**
	 * The number of native inspection workers.
	 */
	readonly workerCount: number;

	/**
	 * The maximum number of queued operations per worker.
	 */
	readonly queueCapacity: number;

	/**
	 * The current queued operation count for each worker.
	 */
	readonly queueLengths: readonly number[];
}

export class AutomodClientError extends Error {
	/**
	 * The machine-readable service error code.
	 */
	public readonly code: number;

	/**
	 * Creates an error returned by the automod service.
	 *
	 * @param code The machine-readable service error code.
	 * @param message The human-readable failure description.
	 */
	public constructor(code: number, message: string) {
		super(message);
		this.name = "AutomodClientError";
		this.code = code;
	}

	/**
	 * Whether the service is missing the requested guild configuration revision.
	 */
	public get configMissing(): boolean {
		return this.code === ConfigMissError;
	}
}

interface PendingRequest {
	/**
	 * Rejects the request when it fails.
	 */
	reject: (error: Error) => void;

	/**
	 * Resolves the request with its decoded payload.
	 */
	resolve: (value: unknown) => void;

	/**
	 * The response opcode expected for this request.
	 */
	response: number;

	/**
	 * Rejects a request which does not receive a response in time.
	 */
	timeout: NodeJS.Timeout;
}

export class AutomodClient {
	/**
	 * The active service socket.
	 */
	private _socket: Socket | null = null;

	/**
	 * A connection attempt shared by concurrent callers.
	 */
	private _connecting: Promise<Socket> | null = null;

	/**
	 * The earliest time at which another connection may be attempted.
	 */
	private _retryAfter = 0;

	/**
	 * The last connection failure returned during backoff.
	 */
	private _connectionError: Error = new Error("The automod service is unavailable.");

	/**
	 * Bytes received after the last complete response frame.
	 */
	private _buffer: Buffer<ArrayBufferLike> = Buffer.alloc(0);

	/**
	 * The next request identifier.
	 */
	private _nextRequestId = 0;

	/**
	 * In-flight requests indexed by request identifier.
	 */
	private readonly _pending = new Map<number, PendingRequest>();

	/**
	 * Shares configuration publication during cold loads and service restart recovery.
	 */
	private readonly _upserts = new Map<string, Promise<number>>();

	/**
	 * Opens the shared service connection and verifies that it responds.
	 */
	public async connect(): Promise<void> {
		const response = await this._request(PingOperation, PongResponse, []);
		if (!Array.isArray(response) || response[0] !== 4) {
			throw new Error("The automod service must be updated to protocol version 4.");
		}
	}

	/**
	 * Closes the local service connection and rejects outstanding requests.
	 */
	public close(): void {
		const error = new Error("The automod service connection was closed.");
		const socket = this._socket;

		this._socket = null;
		this._buffer = Buffer.alloc(0);
		socket?.destroy();

		for (const pending of this._pending.values()) {
			clearTimeout(pending.timeout);
			pending.reject(error);
		}

		this._pending.clear();
	}

	/**
	 * Compiles or replaces one guild's automod configuration.
	 *
	 * @param guildId The Discord guild ID.
	 * @param revision The stable configuration revision.
	 * @param config The serialized validated automod configuration.
	 * @returns The native memory retained by the compiled engine.
	 */
	public async upsertGuild(guildId: string, revision: string, config: string): Promise<number> {
		const key = `${guildId}:${revision}`;
		const active = this._upserts.get(key);
		if (active) return active;
		if (this._upserts.size >= 128) {
			throw new AutomodClientError(
				3,
				"The automod configuration publication queue is full."
			);
		}

		const publication = this._request(
			UpsertOperation,
			UpsertResponse,
			[guildId, revision, config],
			CompilationTimeout
		)
			.then(response => Number((response as readonly [string, number | bigint])[1]))
			.finally(() => this._upserts.delete(key));

		this._upserts.set(key, publication);

		return publication;
	}

	/**
	 * Removes a guild's compiled automod configuration and state.
	 *
	 * @param guildId The Discord guild ID.
	 * @returns Whether the service held an engine for the guild.
	 */
	public async deleteGuild(guildId: string): Promise<boolean> {
		const response = await this._request(DeleteOperation, DeleteResponse, [guildId]);
		return Boolean((response as readonly [boolean])[0]);
	}

	/**
	 * Inspects one message using a previously compiled guild configuration.
	 *
	 * @param data The guild configuration and compact message data.
	 * @returns Every native rule match.
	 */
	public async inspect(data: AutomodInspectionData): Promise<AutomodNativeInspection> {
		try {
			return await this._inspect(data);
		} catch (error) {
			if (!(error instanceof AutomodClientError) || !error.configMissing) throw error;

			await this.upsertGuild(data.guildId, data.revision, data.config);
			return this._inspect(data);
		}
	}

	/**
	 * Retrieves a point-in-time snapshot of the native automod service.
	 *
	 * @returns The service counters, worker count, and queue state.
	 */
	public async stats(): Promise<AutomodServiceStats> {
		const response = await this._request(StatsOperation, StatsResponse, []);
		const [
			inspectedMessages,
			matchedRules,
			failedInspections,
			rejectedOperations,
			loadedGuilds,
			workerCount,
			queueCapacity,
			queueLengths
		] = response as readonly [
			number | bigint,
			number | bigint,
			number | bigint,
			number | bigint,
			number | bigint,
			number | bigint,
			number | bigint,
			readonly (number | bigint)[]
		];

		return {
			inspectedMessages: Number(inspectedMessages),
			matchedRules: Number(matchedRules),
			failedInspections: Number(failedInspections),
			rejectedOperations: Number(rejectedOperations),
			loadedGuilds: Number(loadedGuilds),
			workerCount: Number(workerCount),
			queueCapacity: Number(queueCapacity),
			queueLengths: queueLengths.map(Number)
		};
	}

	/**
	 * Sends one inspection request without config-miss recovery.
	 *
	 * @param data The guild configuration and compact message data.
	 * @returns Every native rule match.
	 */
	private async _inspect(data: AutomodInspectionData): Promise<AutomodNativeInspection> {
		const { guildId, revision, message } = data;
		const response = await this._request(InspectOperation, InspectResponse, [
			guildId,
			revision,
			Date.now() + RequestTimeout,
			[
				message.content,
				message.authorId,
				message.guildId,
				message.channelId,
				message.parentChannelId,
				message.roleIds,
				message.administrator,
				message.authorBot,
				message.webhook,
				message.mentionCount,
				message.roleMentionCount,
				message.mentionEveryone,
				message.attachmentCount,
				message.embedCount,
				message.timestamp,
				message.isEdit ?? false
			]
		]);

		const [matches, limitedRuleIndexes] = response as readonly [
			readonly (readonly [number, number[], string[]])[],
			readonly number[]
		];

		return {
			matches: matches.map(([ruleIndex, triggerIndexes, triggerValues]) => ({
				ruleIndex,
				triggerIndexes,
				triggerValues
			})),
			limitedRuleIndexes
		};
	}

	/**
	 * Sends one multiplexed request to the local service.
	 *
	 * @param operation The request opcode.
	 * @param response The expected response opcode.
	 * @param payload The MessagePack payload.
	 * @param timeoutMs The maximum response time.
	 * @returns The decoded response payload.
	 */
	private async _request(
		operation: number,
		response: number,
		payload: unknown,
		timeoutMs: number = RequestTimeout
	): Promise<unknown> {
		if (this._pending.size >= MaximumPendingRequests) {
			throw new Error("The automod client request queue is full.");
		}

		const socket = await this._getSocket();
		if (
			this._pending.size >= MaximumPendingRequests ||
			socket.writableLength > MaximumFrameSize
		) {
			throw new Error("The automod client request queue is full.");
		}

		const requestId = this._createRequestId();
		const encoded = encode(payload);
		const size = encoded.length + 5;

		if (size > MaximumFrameSize) {
			throw new RangeError("The automod request exceeds the maximum frame size.");
		}

		const frame = Buffer.allocUnsafe(size + 4);

		frame.writeUInt32BE(size, 0);
		frame[4] = operation;
		frame.writeUInt32BE(requestId, 5);
		// Write the encoded payload straight into the frame instead of copying it twice.
		frame.set(encoded, 9);

		return new Promise((resolve, reject) => {
			const timeout = setTimeout(() => {
				this._pending.delete(requestId);
				reject(new Error("The automod service did not respond in time."));
			}, timeoutMs);

			timeout.unref();

			this._pending.set(requestId, { reject, resolve, response, timeout });

			socket.write(frame, error => {
				if (!error) return;

				clearTimeout(timeout);
				this._pending.delete(requestId);
				reject(error);
			});
		});
	}

	/**
	 * Returns the active service socket or opens a new one.
	 */
	private async _getSocket(): Promise<Socket> {
		if (this._socket && !this._socket.destroyed) return this._socket;
		if (this._connecting) return this._connecting;
		if (Date.now() < this._retryAfter) throw this._connectionError;

		this._connecting = new Promise<Socket>((resolve, reject) => {
			const socket = createConnection(process.env.AUTOMOD_SOCKET ?? defaultSocketPath());

			const fail = (error: Error) => {
				this._connectionError = error;
				this._retryAfter = Date.now() + ReconnectDelay;
				socket.destroy();
				reject(error);
			};

			socket.once("error", fail);
			socket.once("connect", () => {
				socket.off("error", fail);
				this._socket = socket;
				this._buffer = Buffer.alloc(0);
				this._retryAfter = 0;
				socket.on("data", chunk =>
					this._receive(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
				);
				socket.on("error", () => socket.destroy());
				socket.on("close", () => this._disconnect(socket));
				resolve(socket);
			});
		}).finally(() => {
			this._connecting = null;
		});

		return this._connecting;
	}

	/**
	 * Processes every complete response in a received socket chunk.
	 *
	 * @param chunk The bytes received from the service.
	 */
	private _receive(chunk: Buffer<ArrayBufferLike>): void {
		this._buffer = this._buffer.length === 0 ? chunk : Buffer.concat([this._buffer, chunk]);
		let offset = 0;

		while (this._buffer.length - offset >= 4) {
			const size = this._buffer.readUInt32BE(offset);
			if (size < 5 || size > MaximumFrameSize) {
				this._socket?.destroy(
					new Error("The automod service returned an invalid frame.")
				);
				return;
			}

			if (this._buffer.length - offset - 4 < size) break;

			const start = offset + 4;
			const operation = this._buffer[start]!;
			const requestId = this._buffer.readUInt32BE(start + 1);

			try {
				const payload = decode(this._buffer.subarray(start + 5, start + size));

				this._resolve(operation, requestId, payload);
			} catch (error) {
				this._socket?.destroy(
					error instanceof Error
						? error
						: new Error("The automod service returned an invalid payload.")
				);
				return;
			}

			offset = start + size;
		}

		if (offset > 0) this._buffer = this._buffer.subarray(offset);
	}

	/**
	 * Resolves or rejects one pending request.
	 *
	 * @param operation The response opcode.
	 * @param requestId The matching request identifier.
	 * @param payload The decoded response payload.
	 */
	private _resolve(operation: number, requestId: number, payload: unknown): void {
		const pending = this._pending.get(requestId);
		if (!pending) return;

		clearTimeout(pending.timeout);
		this._pending.delete(requestId);

		if (operation === ErrorResponse) {
			const [code, message] = payload as readonly [number, string];

			pending.reject(new AutomodClientError(code, message));
			return;
		}

		if (operation !== pending.response) {
			pending.reject(
				new Error(`The automod service returned unexpected opcode ${operation}.`)
			);
			return;
		}

		pending.resolve(payload);
	}

	/**
	 * Clears a closed connection and rejects its pending requests.
	 *
	 * @param socket The socket which closed.
	 */
	private _disconnect(socket: Socket): void {
		if (this._socket !== socket) return;

		this._socket = null;
		this._buffer = Buffer.alloc(0);
		this._connectionError = new Error("The automod service connection closed.");
		this._retryAfter = Date.now() + ReconnectDelay;

		for (const pending of this._pending.values()) {
			clearTimeout(pending.timeout);
			pending.reject(this._connectionError);
		}

		this._pending.clear();
	}

	/**
	 * Allocates an unused unsigned 32-bit request identifier.
	 */
	private _createRequestId(): number {
		do {
			this._nextRequestId = (this._nextRequestId + 1) >>> 0;
		} while (this._pending.has(this._nextRequestId));

		return this._nextRequestId;
	}
}

/**
 * Returns the platform's default local automod endpoint.
 */
function defaultSocketPath(): string {
	return process.platform === "win32"
		? String.raw`\\.\pipe\repaint-automod`
		: "/run/repaint/automod.sock";
}
