/**
 * A process that answers the dashboard's calls for the guilds on some shards. Today the bot is one
 * process that owns every shard, so its only worker runs handlers in place. A worker in another
 * process would send the same key, request and deadline to it.
 */
export interface DashboardWorker {
	/**
	 * The shards whose guilds this worker has.
	 */
	readonly shards: readonly number[];

	/**
	 * Runs an endpoint's handler.
	 *
	 * @param key The endpoint's method and path.
	 * @param request The parsed request.
	 * @param deadline When the dashboard stops waiting, in milliseconds since 1970.
	 * @returns The handler's response.
	 */
	call(key: string, request: unknown, deadline: number): Promise<unknown>;
}

/**
 * Sends each guild's calls to the worker that owns its shard, so the dashboard never needs to know
 * how the bot is split into processes.
 */
export class DashboardWorkers {
	/**
	 * @param workers Every worker, covering every shard between them.
	 * @param shardCount How many shards the bot runs.
	 */
	public constructor(
		private readonly workers: readonly DashboardWorker[],
		private readonly shardCount: number
	) {}

	/**
	 * Finds the worker that owns a guild, using Discord's shard formula.
	 *
	 * @param guildId The guild.
	 * @returns Its worker.
	 * @throws If no worker owns the guild's shard.
	 */
	public forGuild(guildId: string): DashboardWorker {
		const shard = Number((BigInt(guildId) >> 22n) % BigInt(this.shardCount));
		const worker = this.workers.find(candidate => candidate.shards.includes(shard));

		if (!worker) throw new Error(`No worker owns shard ${shard}.`);
		return worker;
	}

	/**
	 * Gets a worker for a call that takes no guild.
	 *
	 * @returns The first worker.
	 */
	public any(): DashboardWorker {
		return this.workers[0]!;
	}

	/**
	 * Gets every worker, for a call whose answers are joined.
	 *
	 * @returns The workers.
	 */
	public all(): readonly DashboardWorker[] {
		return this.workers;
	}
}
