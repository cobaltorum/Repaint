import { GatewayAPI } from "@discordjs/core";
import { REST } from "@discordjs/rest";
import { setTimeout as sleep } from "node:timers/promises";

import { Shard } from "./Shard.js";

import type { ChildProcess } from "node:child_process";
import type { ShardMessage, ShardProtocolMessage } from "./Types.js";

/**
 * Hooks for shard process lifecycle and application messages.
 */
export interface ShardingManagerHooks {
	/** Called when an unexpected exit schedules an automatic restart, with its delay in milliseconds. */
	respawnScheduled?: (shard: Shard, delay: number) => void;
	/** Called after the manager creates a shard worker. */
	shardCreate?: (shard: Shard) => void;
	/** Called after the manager spawns a shard worker process. */
	spawn?: (shard: Shard, process: ChildProcess) => void;
	/** Called when every gateway shard in a worker reports readiness. */
	ready?: (shard: Shard) => void;
	/** Called when a shard worker sends an application message. */
	message?: (shard: Shard, message: unknown) => void;
	/** Called when a shard worker disconnects from its IPC channel. */
	disconnect?: (shard: Shard) => void;
	/** Called when a shard worker process reports an error. */
	error?: (shard: Shard, error: Error) => void;
	/** Called when a shard worker process exits. */
	death?: (
		shard: Shard,
		process: ChildProcess,
		code: number | null,
		signal: NodeJS.Signals | null
	) => void;
}

/**
 * Options for creating a {@link ShardingManager}.
 */
export interface ShardingManagerOptions {
	/**
	 * Hooks for process lifecycle and application IPC.
	 */
	hooks?: ShardingManagerHooks;

	/**
	 * Arguments passed to the executable that starts each shard process.
	 *
	 * @defaultValue `process.execArgv`
	 */
	execArgv?: string[];

	/**
	 * Arguments passed to the shard script.
	 *
	 * @defaultValue `[]`
	 */
	shardArgs?: string[];

	/**
	 * The shard IDs managed by this instance.
	 *
	 * @remarks Use `"auto"` to create a contiguous range starting at zero.
	 * @defaultValue `"auto"`
	 */
	shardList?: number[] | "auto";

	/**
	 * The maximum number of gateway shards assigned to each child process.
	 *
	 * @remarks The final worker may receive fewer shards when the assigned shard
	 * count is not evenly divisible by this value.
	 * @defaultValue `1`
	 */
	shardsPerWorker?: number;

	/**
	 * Whether a shard should restart after its process exits.
	 *
	 * @defaultValue `true`
	 */
	respawn?: boolean;

	/**
	 * Initial automatic restart delay in milliseconds.
	 * @defaultValue `1000`
	 */
	respawnDelay?: number;
	/**
	 * Maximum automatic restart delay in milliseconds.
	 * @defaultValue `30000`
	 */
	respawnMaxDelay?: number;
	/**
	 * Time a worker must remain continuously ready before its crash backoff resets, in milliseconds.
	 * @defaultValue `60000`
	 */
	respawnResetAfter?: number;

	/**
	 * Whether spawned shard processes use piped rather than inherited stdio.
	 *
	 * @defaultValue `false`
	 */
	silent?: boolean;

	/**
	 * The bot token used to request Discord's recommended shard count.
	 *
	 * @remarks Supply a token when you want Discord to recommend the shard count.
	 * Without one, the manager falls back to one shard.
	 */
	token?: string;

	/**
	 * The total number of shards used by the application.
	 *
	 * @remarks This can be larger than the number of shards managed by this
	 * instance when the workload is distributed across multiple managers.
	 * @defaultValue `"auto"`
	 */
	totalShards?: number | "auto";

	/**
	 * Additional environment variables passed to each shard process.
	 *
	 * @remarks These values override `process.env`. The manager then sets
	 * `DISCORD_SHARD_ID`, `DISCORD_SHARD_IDS`, and `DISCORD_SHARD_COUNT`.
	 */
	env?: NodeJS.ProcessEnv;

	/**
	 * The working directory used by shard processes.
	 */
	cwd?: string;

	/**
	 * The number of milliseconds to wait for shard readiness and IPC responses.
	 *
	 * @remarks Use `-1` to disable these timeouts.
	 * @defaultValue `30000`
	 */
	timeout?: number;
}

/**
 * Options for spawning multiple shards.
 */
export interface MultipleShardSpawnOptions {
	/**
	 * The number of shards to spawn.
	 *
	 * @remarks Use `"auto"` to spawn the resolved total shard count.
	 * @defaultValue `"auto"`
	 */
	amount?: number | "auto";

	/**
	 * The number of milliseconds to wait between shard worker spawns.
	 *
	 * @defaultValue `5000`
	 */
	delay?: number;

	/**
	 * The number of milliseconds to wait for each worker to report readiness.
	 *
	 * @remarks Use `-1` to return after spawning each process without waiting for
	 * readiness.
	 */
	timeout?: number;
}

/**
 * Options for respawning multiple shards.
 */
export interface MultipleShardRespawnOptions extends MultipleShardSpawnOptions {
	/**
	 * The number of milliseconds to wait between shard worker restarts.
	 *
	 * @defaultValue `5000`
	 */
	shardDelay?: number;
}

/**
 * Options for evaluating a function across shard processes.
 *
 * @typeParam Context The serializable context supplied to the function.
 */
export interface BroadcastEvalRequestOptions<Context = unknown> {
	/**
	 * Serializable context passed to the evaluated function.
	 */
	context?: Context;

	/**
	 * The shard on which to evaluate the function.
	 *
	 * @remarks Omit this value to target every managed shard.
	 */
	shard?: number;

	/**
	 * The number of milliseconds to wait for each shard to respond.
	 *
	 * @remarks Use `-1` to disable the response timeout.
	 */
	timeout?: number;
}

/**
 * Spawns and supervises shard processes for application-defined state.
 *
 * @remarks The manager owns process lifecycle, readiness, and IPC. Each child
 * decides which application state it exposes through
 * `connectToShardingManager`.
 */
export class ShardingManager {
	/** Hooks for process lifecycle and application IPC. */
	public readonly hooks: ShardingManagerHooks;
	/** Arguments passed to the executable that starts each shard. */
	public readonly execArgv: string[];
	/** Arguments passed to the shard script. */
	public readonly shardArgs: string[];
	/** The shard IDs managed by this instance. */
	public readonly shardList: number[] | "auto";
	/** The maximum number of gateway shards assigned to each child process. */
	public readonly shardsPerWorker: number;
	/** Whether shards restart after exiting. */
	public readonly respawn: boolean;
	/** Initial automatic restart delay in milliseconds. */
	public readonly respawnDelay: number;
	/** Upper bound for the exponential restart delay in milliseconds. */
	public readonly respawnMaxDelay: number;
	/** Continuous ready time required to reset the crash backoff, in milliseconds. */
	public readonly respawnResetAfter: number;
	/** Whether shard processes use piped stdio. */
	public readonly silent: boolean;
	/** The token used to request Discord's recommended shard count. */
	public readonly token: string | null;
	/** Additional environment variables passed to shard processes. */
	public readonly env: NodeJS.ProcessEnv;
	/** The working directory used by shard processes. */
	public readonly cwd?: string;
	/** The default readiness and IPC response timeout. */
	public readonly timeout: number;
	/** The total number of shards used by the application. */
	public totalShards: number | "auto";
	/**
	 * Gateway shards assigned to this manager, keyed by shard ID.
	 *
	 * @remarks Multiple entries reference the same worker when shard grouping is
	 * enabled. Use {@link workers} to iterate child processes exactly once.
	 */
	public readonly shards = new Map<number, Shard>();
	/** Child processes created by this manager, keyed by their primary shard ID. */
	public readonly workers = new Map<number, Shard>();

	/**
	 * Creates a sharding manager.
	 *
	 * @param file The path to the script executed by each shard process.
	 * @param options Options controlling shard selection, processes, and timeouts.
	 */
	public constructor(
		public readonly file: string,
		options: ShardingManagerOptions = {}
	) {
		this.hooks = options.hooks ?? {};
		this.execArgv = options.execArgv ?? process.execArgv;
		this.shardArgs = options.shardArgs ?? [];
		this.shardList = options.shardList ?? "auto";
		this.shardsPerWorker = options.shardsPerWorker ?? 1;
		this.respawn = options.respawn ?? true;
		this.respawnDelay = options.respawnDelay ?? 1_000;
		this.respawnMaxDelay = options.respawnMaxDelay ?? 30_000;
		this.respawnResetAfter = options.respawnResetAfter ?? 60_000;
		for (const [name, value] of Object.entries({
			respawnDelay: this.respawnDelay,
			respawnMaxDelay: this.respawnMaxDelay,
			respawnResetAfter: this.respawnResetAfter
		})) {
			if (!Number.isSafeInteger(value) || value < 1 || value > 2_147_483_647) {
				throw new RangeError(`${name} must be a positive timer-safe integer.`);
			}
		}
		if (this.respawnMaxDelay < this.respawnDelay) {
			throw new RangeError("respawnMaxDelay must be at least respawnDelay.");
		}
		this.silent = options.silent ?? false;
		this.token = options.token ?? null;
		this.totalShards = options.totalShards ?? "auto";
		this.env = options.env ?? {};
		this.cwd = options.cwd;
		this.timeout = options.timeout ?? 30_000;

		if (!Number.isSafeInteger(this.shardsPerWorker) || this.shardsPerWorker < 1) {
			throw new RangeError("shardsPerWorker must be a positive safe integer.");
		}

		if (
			this.totalShards !== "auto" &&
			(!Number.isSafeInteger(this.totalShards) || this.totalShards < 1)
		) {
			throw new RangeError("totalShards must be a positive safe integer or auto.");
		}
	}

	/**
	 * Spawns the shards assigned to this manager.
	 *
	 * @remarks The manager partitions the assigned gateway shard IDs into child
	 * processes according to {@link shardsPerWorker}. Workers are spawned one at
	 * a time, and each spawn waits for the child application to call
	 * `ShardConnection#notifyReady`, unless readiness waiting is disabled.
	 * @param options Options controlling the shard amount, delay, and timeout.
	 * @returns All shards managed by this instance.
	 */
	public async spawn(options: MultipleShardSpawnOptions = {}): Promise<Map<number, Shard>> {
		const shardIds = await this.resolveShardIds(options.amount);
		const groups = partition(shardIds, this.shardsPerWorker);
		const delay = options.delay ?? 5_000;

		for (const ids of groups) {
			const worker = this.createShardGroup(ids);
			await worker.spawn({ timeout: options.timeout });
			if (delay > 0 && ids !== groups.at(-1)) await sleep(delay);
		}

		return this.shards;
	}

	/**
	 * Creates a single-shard worker without spawning its child process.
	 *
	 * @remarks If the shard exists, the manager returns it without calling the
	 * `shardCreate` hook.
	 * @param id The shard ID to create.
	 * @returns The new or existing shard.
	 */
	public createShard(id = this.shards.size): Shard {
		return this.createShardGroup([id]);
	}

	/**
	 * Creates one child process that owns a group of gateway shard IDs.
	 *
	 * @remarks Every gateway shard ID can belong to only one worker. Calling this
	 * method again with an identical group returns the existing worker.
	 * @param ids The gateway shard IDs assigned to the child process.
	 * @returns The new or existing shard worker.
	 */
	public createShardGroup(ids: readonly number[]): Shard {
		const shardIds = [...ids];
		if (shardIds.length === 0) {
			throw new RangeError("A shard worker requires at least one ID.");
		}

		for (const id of shardIds) {
			if (!Number.isSafeInteger(id) || id < 0) {
				throw new RangeError("Shard IDs must be non-negative safe integers.");
			}

			if (this.totalShards !== "auto" && id >= this.totalShards) {
				throw new RangeError(`Shard ID ${id} exceeds the configured shard count.`);
			}
		}

		if (new Set(shardIds).size !== shardIds.length) {
			throw new RangeError("A shard worker cannot contain duplicate shard IDs.");
		}

		const existingWorkers = new Set(
			shardIds.map(id => this.shards.get(id)).filter(worker => worker !== undefined)
		);

		if (existingWorkers.size === 1) {
			const existing = existingWorkers.values().next().value!;
			if (sameShardIds(existing.ids, shardIds)) return existing;
		}

		if (existingWorkers.size > 0) {
			throw new Error("One or more shard IDs already belong to another worker.");
		}

		const worker = new Shard(this, shardIds);
		this.workers.set(worker.id, worker);

		for (const id of shardIds) this.shards.set(id, worker);

		this.hooks.shardCreate?.(worker);
		return worker;
	}

	/**
	 * Restarts every shard worker managed by this instance.
	 *
	 * @param options Options controlling restart delays and readiness timeouts.
	 * @returns All shards managed by this instance.
	 */
	public async respawnAll(
		options: MultipleShardRespawnOptions = {}
	): Promise<Map<number, Shard>> {
		const delay = options.shardDelay ?? 5_000;
		const workers = [...this.workers.values()];
		for (const worker of workers) {
			await worker.respawn({ timeout: options.timeout });
			if (delay > 0 && worker !== workers.at(-1)) await sleep(delay);
		}
		return this.shards;
	}

	/**
	 * Sends an application message to every managed shard worker.
	 *
	 * @param message The serializable message to send.
	 * @returns A promise that resolves after every worker accepts the message.
	 */
	public broadcast(message: ShardMessage): Promise<void[]> {
		return Promise.all([...this.workers.values()].map(worker => worker.send(message)));
	}

	/**
	 * Evaluates a function against the target registered in each selected worker.
	 *
	 * @remarks The manager serializes the function before sending it. Supply
	 * values from the current scope through `options.context`.
	 * @typeParam Result The value returned by each shard.
	 * @typeParam Target The application-defined value registered in each shard.
	 * @typeParam Context The serializable context supplied to the function.
	 * @param script The function to evaluate.
	 * @param options Context, shard selection, and timeout options.
	 * @returns One result from each selected worker.
	 */
	public broadcastEval<Result = unknown, Target = unknown, Context = unknown>(
		script: (target: Target, context: Context) => Result | Promise<Result>,
		options: BroadcastEvalRequestOptions<Context> = {}
	): Promise<Result[]> {
		return this.broadcastSerializedEval(String(script), options);
	}

	/**
	 * Fetches a dot-separated property from each selected shard target.
	 *
	 * @example Fetching `"gateway.status"` reads `target.gateway.status`.
	 * @typeParam Result The type of the resolved property value.
	 * @param prop The property path to resolve.
	 * @param options Shard selection and timeout options.
	 * @returns One value from each selected worker.
	 */
	public fetchValues<Result = unknown>(
		prop: string,
		options: { shard?: number; timeout?: number } = {}
	): Promise<Result[]> {
		return Promise.all(
			[...this.targetWorkers(options.shard)].map(shard =>
				shard.fetchValue<Result>(prop, { timeout: options.timeout })
			)
		);
	}

	/**
	 * Handles a cross-shard request received from a child process.
	 *
	 * @param source The shard that sent the request and will receive the response.
	 * @param message The validated protocol request.
	 *
	 * @internal
	 */
	public async handleRequest(source: Shard, message: ShardProtocolMessage): Promise<void> {
		if (message.op !== "broadcastEval" && message.op !== "fetchValues") return;

		try {
			const result =
				message.op === "broadcastEval"
					? await this.broadcastSerializedEval(message.script, {
							context: message.context,
							shard: message.shard
						})
					: await this.fetchValues(message.prop, { shard: message.shard });
			await source.send({
				nonce: message.nonce,
				ok: true,
				op: "response",
				result,
				scope: "discord-core:sharding"
			});
		} catch (error) {
			await source.send({
				error: error instanceof Error ? error.message : String(error),
				nonce: message.nonce,
				ok: false,
				op: "response",
				scope: "discord-core:sharding"
			});
		}
	}

	/**
	 * Evaluates a serialized function in each selected shard worker.
	 *
	 * @param script The serialized function to evaluate.
	 * @param options Context, shard selection, and timeout options.
	 * @returns One result from each selected worker.
	 *
	 * @internal
	 */
	private broadcastSerializedEval<Result = unknown, Context = unknown>(
		script: string,
		options: BroadcastEvalRequestOptions<Context> = {}
	): Promise<Result[]> {
		return Promise.all(
			[...this.targetWorkers(options.shard)].map(shard =>
				shard.eval<Result>(script, {
					context: options.context,
					timeout: options.timeout
				})
			)
		);
	}

	/**
	 * Resolves the workers targeted by a manager operation.
	 *
	 * @param id A gateway shard ID belonging to the worker to target, or
	 * `undefined` to target every worker.
	 * @returns The selected workers.
	 *
	 * @internal
	 */
	private targetWorkers(id?: number): Iterable<Shard> {
		if (id === undefined) return this.workers.values();
		const shard = this.shards.get(id);
		if (!shard) throw new Error(`Shard ${id} does not exist.`);
		return [shard];
	}

	/**
	 * Resolves the shard IDs that should be spawned.
	 *
	 * @param amount The requested number of shards, or `"auto"` to use the
	 * resolved total shard count.
	 * @returns The shard IDs to spawn.
	 *
	 * @internal
	 */
	private async resolveShardIds(amount: number | "auto" = "auto"): Promise<number[]> {
		if (this.shardList !== "auto") {
			if (this.shardList.length === 0) {
				throw new RangeError("shardList must contain at least one shard ID.");
			}

			if (this.totalShards === "auto") {
				this.totalShards = this.token
					? await this.resolveTotalShards()
					: Math.max(...this.shardList) + 1;
			}

			return this.shardList;
		}

		if (amount !== "auto" && this.totalShards === "auto") {
			this.totalShards = amount;
			return Array.from({ length: amount }, (_, id) => id);
		}

		const total = await this.resolveTotalShards();
		return Array.from({ length: amount === "auto" ? total : amount }, (_, id) => id);
	}

	/**
	 * Resolves the application's total shard count.
	 *
	 * @remarks When no explicit count or token is available, this falls back to a
	 * single shard.
	 * @returns The resolved total shard count.
	 *
	 * @internal
	 */
	private async resolveTotalShards(): Promise<number> {
		if (this.totalShards !== "auto") return this.totalShards;
		if (!this.token) return (this.totalShards = 1);

		const rest = new REST({ version: "10" }).setToken(this.token);
		const gatewayBot = await new GatewayAPI(rest).getBot();
		const recommended = gatewayBot.shards;
		return (this.totalShards =
			Number.isInteger(recommended) && recommended > 0 ? recommended : 1);
	}
}

/**
 * Partitions gateway shard IDs into worker-sized groups.
 *
 * @param shardIds The gateway shard IDs to partition.
 * @param size The maximum number of IDs in each group.
 * @returns Contiguous groups in the same order as the input.
 */
function partition(shardIds: readonly number[], size: number): number[][] {
	const groups: number[][] = [];

	for (let index = 0; index < shardIds.length; index += size) {
		groups.push(shardIds.slice(index, index + size));
	}

	return groups;
}

/**
 * Compares two ordered gateway shard ID groups.
 *
 * @param first The existing worker assignment.
 * @param second The requested worker assignment.
 * @returns Whether both assignments contain the same IDs in the same order.
 */
function sameShardIds(first: readonly number[], second: readonly number[]): boolean {
	return first.length === second.length && first.every((id, index) => id === second[index]);
}
