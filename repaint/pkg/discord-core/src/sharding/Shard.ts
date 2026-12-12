import { fork, type ChildProcess } from "node:child_process";
import { once } from "node:events";

import {
	isShardProtocolMessage,
	type ShardEvalOptions,
	type ShardFetchValueOptions,
	type ShardMessage
} from "./Types.js";

import type { ShardingManager } from "./ShardingManager.js";

/**
 * Options for spawning a shard process.
 */
export interface ShardSpawnOptions {
	/**
	 * The number of milliseconds to wait for the shard to become ready.
	 *
	 * @remarks Use `-1` to return after spawning without waiting for readiness.
	 */
	timeout?: number;
}

/**
 * A child process supervised by a {@link ShardingManager}.
 *
 * @remarks A shard worker manages process lifecycle, readiness, application
 * messages, and request-response IPC for one or more gateway shard IDs.
 * Application code handles Discord gateway events.
 */
export class Shard {
	/**
	 * The gateway shard IDs managed by this child process.
	 */
	public readonly ids: readonly number[];

	/**
	 * The primary gateway shard ID managed by this child process.
	 *
	 * @remarks This is the first value in {@link ids}. It preserves the
	 * single-shard identifier used by existing lifecycle hooks and logs.
	 */
	public readonly id: number;

	/**
	 * The active child process, or `null` when the shard is not running.
	 */
	public process: ChildProcess | null = null;

	/**
	 * Whether the child application has reported that it is ready.
	 */
	public ready = false;

	/**
	 * The next request identifier used by manager-to-shard IPC.
	 *
	 * @internal
	 */
	private nextNonce = 0;

	/**
	 * The promise callbacks for the current readiness wait.
	 *
	 * @internal
	 */
	private readiness: PromiseWithResolvers<void> | null = null;

	/**
	 * Whether the next process exit should skip automatic respawning.
	 *
	 * @internal
	 */
	private suppressRespawn = false;

	/** Pending automatic restart; explicit spawn or kill cancels it. */
	private restartTimer: NodeJS.Timeout | null = null;
	/** Number of consecutive short-lived workers, capped to keep exponential arithmetic bounded. */
	private restartAttempts = 0;
	/** Monotonic timestamp when the current worker first reported readiness. */
	private readySince: number | null = null;

	/**
	 * Requests that are waiting for responses from the child process.
	 *
	 * @internal
	 */
	private pending: Map<
		string,
		{
			resolve(value: unknown): void;
			reject(error: Error): void;
			timer?: NodeJS.Timeout;
		}
	> | null = null;

	/**
	 * Creates a shard worker.
	 *
	 * @param manager The manager that owns the shard.
	 * @param ids The gateway shard ID or IDs assigned to the child process.
	 */
	public constructor(
		public readonly manager: ShardingManager,
		ids: number | readonly number[]
	) {
		const shardIds = typeof ids === "number" ? [ids] : [...ids];
		if (shardIds.length === 0)
			throw new RangeError("A shard worker requires at least one ID.");

		for (const id of shardIds) {
			if (!Number.isSafeInteger(id) || id < 0) {
				throw new RangeError("Shard IDs must be non-negative safe integers.");
			}
		}

		if (new Set(shardIds).size !== shardIds.length) {
			throw new RangeError("A shard worker cannot contain duplicate shard IDs.");
		}

		this.ids = Object.freeze(shardIds);
		this.id = shardIds[0]!;
	}

	/**
	 * Spawns the shard worker process.
	 *
	 * @remarks The manager's environment, arguments, assigned shard IDs, and
	 * total shard count are passed to the child. If the worker is already
	 * running, its current process is returned.
	 * @param options Options controlling readiness timeout behavior.
	 * @returns The spawned child process after it reports readiness, unless the
	 * readiness timeout is disabled.
	 */
	public async spawn(options: ShardSpawnOptions = {}): Promise<ChildProcess> {
		this.cancelRestart();
		if (this.process) return this.process;

		this.suppressRespawn = false;
		this.ready = false;
		this.readySince = null;
		const child = fork(this.manager.file, this.manager.shardArgs, {
			cwd: this.manager.cwd,
			env: {
				...process.env,
				...this.manager.env,
				DISCORD_SHARD_ID: String(this.id),
				DISCORD_SHARD_IDS: this.ids.join(","),
				DISCORD_SHARD_COUNT: String(this.resolveSpawnShardCount())
			},
			execArgv: this.manager.execArgv,
			silent: this.manager.silent
		});

		this.process = child;
		this.manager.hooks.spawn?.(this, child);
		child.on("message", message => this.handleMessage(message));
		child.once("disconnect", () => {
			const error = new Error(
				`Shard worker ${this.formatIds()} disconnected before responding.`
			);
			this.rejectAll(error);
			this.rejectReadiness(error);
			this.manager.hooks.disconnect?.(this);
		});
		child.once("error", error => {
			this.rejectReadiness(error);
			this.manager.hooks.error?.(this, error);
		});
		child.once("exit", (code, signal) => {
			const error = new Error(
				`Shard worker ${this.formatIds()} exited before responding.`
			);
			this.rejectAll(error);
			this.rejectReadiness(error);
			if (
				this.readySince !== null &&
				performance.now() - this.readySince >= this.manager.respawnResetAfter
			) {
				this.restartAttempts = 0;
			}
			this.readySince = null;
			this.ready = false;
			this.process = null;
			const shouldRespawn = this.manager.respawn && !this.suppressRespawn;
			if (shouldRespawn) this.scheduleRestart();
			this.manager.hooks.death?.(this, child, code, signal);
		});

		const timeout = options.timeout ?? this.manager.timeout;
		if (timeout === -1) return child;

		const readiness = Promise.withResolvers<void>();
		this.readiness = readiness;
		let timer: NodeJS.Timeout | undefined;
		try {
			await Promise.race([
				readiness.promise,
				new Promise((_, reject) => {
					timer = setTimeout(
						() =>
							reject(
								new Error(
									`Shard worker ${this.formatIds()} did not become ready within ${timeout}ms.`
								)
							),
						timeout
					);
				})
			]);
		} catch (error) {
			if (this.process === child) {
				this.suppressRespawn = true;
				if (child.kill()) await once(child, "exit");
			}

			throw error;
		} finally {
			if (timer) clearTimeout(timer);
			if (this.readiness === readiness) this.readiness = null;
		}

		return child;
	}

	/**
	 * Stops the shard process.
	 *
	 * @remarks Calling this method when the shard is not running has no effect.
	 * @param signal The signal sent to the child process.
	 * @returns A promise that resolves after the child exits.
	 */
	public async kill(signal: NodeJS.Signals = "SIGTERM"): Promise<void> {
		this.cancelRestart();
		this.restartAttempts = 0;
		this.suppressRespawn = true;
		const child = this.process;
		if (!child) return;
		child.kill(signal);
		await once(child, "exit");
	}

	/**
	 * Stops and starts the shard process.
	 *
	 * @param options Options passed to {@link Shard.spawn}.
	 * @returns The new child process.
	 */
	public async respawn(options: ShardSpawnOptions = {}): Promise<ChildProcess> {
		await this.kill();
		return this.spawn(options);
	}

	/**
	 * Sends an application message to the shard process.
	 *
	 * @param message The serializable message to send.
	 * @returns A promise that resolves after Node accepts the message for sending.
	 */
	public send(message: ShardMessage): Promise<void> {
		const child = this.process;
		if (!child?.connected)
			return Promise.reject(
				new Error(`Shard worker ${this.formatIds()} is not connected.`)
			);
		return new Promise((resolve, reject) => {
			child.send(message, error => (error ? reject(error) : resolve()));
		});
	}

	/**
	 * Evaluates a serialized function against the target registered in the shard.
	 *
	 * @typeParam Result The value returned by the evaluated function.
	 * @param script The serialized function to evaluate.
	 * @param options Context and timeout options for the request.
	 * @returns The value returned by the evaluated function.
	 */
	public eval<Result = unknown>(
		script: string,
		options: ShardEvalOptions = {}
	): Promise<Result> {
		return this.request<Result>(
			"eval",
			{ script, context: options.context },
			options.timeout
		);
	}

	/**
	 * Fetches a dot-separated property from the target registered in the shard.
	 *
	 * @example Fetching `"gateway.status"` reads `target.gateway.status`.
	 * @typeParam Result The type of the resolved property value.
	 * @param prop The property path to resolve.
	 * @param options Timeout options for the request.
	 * @returns The resolved property value.
	 */
	public fetchValue<Result = unknown>(
		prop: string,
		options: ShardFetchValueOptions = {}
	): Promise<Result> {
		return this.request<Result>("fetchValue", { prop }, options.timeout);
	}

	/**
	 * Routes a message received from the child process.
	 *
	 * @param message The message received over the IPC channel.
	 *
	 * @internal
	 */
	private handleMessage(message: unknown): void {
		if (!isShardProtocolMessage(message)) {
			this.manager.hooks.message?.(this, message);
			return;
		}

		if (message.op === "ready") {
			this.readySince ??= performance.now();
			this.ready = true;
			this.readiness?.resolve();
			this.manager.hooks.ready?.(this);
			return;
		}

		if (message.op === "response") {
			const request = this.pending?.get(message.nonce);
			if (!request) return;
			if (request.timer) clearTimeout(request.timer);
			this.pending?.delete(message.nonce);
			if (this.pending?.size === 0) this.pending = null;
			if (message.ok) request.resolve(message.result);
			else request.reject(new Error(message.error));
			return;
		}

		void this.manager.handleRequest(this, message);
	}

	/**
	 * Sends a protocol request to the child and waits for its response.
	 *
	 * @param op The operation to perform.
	 * @param data The operation-specific request data.
	 * @param timeout The number of milliseconds to wait for a response.
	 * @returns The value returned by the shard.
	 *
	 * @internal
	 */
	private request<Result>(op: "eval" | "fetchValue", data: object, timeout?: number) {
		const nonce = String(this.nextNonce++);
		const wait = timeout ?? this.manager.timeout;

		return new Promise<Result>((resolve, reject) => {
			const timer =
				wait === -1
					? undefined
					: setTimeout(() => {
							this.pending?.delete(nonce);
							if (this.pending?.size === 0) this.pending = null;
							reject(
								new Error(
									`Shard worker ${this.formatIds()} did not respond within ${wait}ms.`
								)
							);
						}, wait);
			(this.pending ??= new Map()).set(nonce, {
				resolve: resolve as (value: unknown) => void,
				reject,
				timer
			});

			this.send({ ...data, nonce, op, scope: "discord-core:sharding" }).catch(error => {
				if (timer) clearTimeout(timer);
				this.pending?.delete(nonce);
				if (this.pending?.size === 0) this.pending = null;
				reject(error);
			});
		});
	}

	/**
	 * Rejects every outstanding request for this shard.
	 *
	 * @param error The error used to reject the requests.
	 *
	 * @internal
	 */
	private rejectAll(error: Error): void {
		if (!this.pending) return;
		for (const request of this.pending.values()) {
			if (request.timer) clearTimeout(request.timer);
			request.reject(error);
		}
		this.pending.clear();
		this.pending = null;
	}

	/**
	 * Rejects the current readiness wait.
	 *
	 * @param error The error raised before the shard became ready.
	 *
	 * @internal
	 */
	private rejectReadiness(error: Error): void {
		this.readiness?.reject(error);
		this.readiness = null;
	}

	/** Schedules a capped exponential retry without resetting on a brief READY handshake. */
	private scheduleRestart(): void {
		if (this.restartTimer || this.suppressRespawn || this.process) return;
		const delay = Math.min(
			this.manager.respawnMaxDelay,
			this.manager.respawnDelay * 2 ** this.restartAttempts
		);
		this.restartAttempts = Math.min(this.restartAttempts + 1, 31);
		this.restartTimer = setTimeout(() => {
			this.restartTimer = null;
			void this.spawn().catch(error => {
				this.manager.hooks.error?.(this, error);
				if (!this.process && !this.suppressRespawn) this.scheduleRestart();
			});
		}, delay);
		this.manager.hooks.respawnScheduled?.(this, delay);
	}

	/** Cancels a delayed restart before an explicit lifecycle operation. */
	private cancelRestart(): void {
		if (this.restartTimer) clearTimeout(this.restartTimer);
		this.restartTimer = null;
	}

	/**
	 * Resolves the total shard count to inject when code calls `spawn` on a shard.
	 *
	 * @returns The configured shard count or the smallest count that includes all
	 * known shard IDs.
	 *
	 * @internal
	 */
	private resolveSpawnShardCount(): number {
		if (this.manager.totalShards !== "auto") return this.manager.totalShards;
		return Math.max(...this.ids, ...this.manager.shards.keys()) + 1;
	}

	/**
	 * Formats the worker's gateway shard IDs for diagnostics.
	 *
	 * @returns A bracketed, comma-separated list of shard IDs.
	 *
	 * @internal
	 */
	private formatIds(): string {
		return `[${this.ids.join(", ")}]`;
	}
}
