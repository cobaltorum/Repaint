import { createHash } from "node:crypto";
import { RESTPutAPIApplicationGuildCommandsJSONBody, Snowflake } from "@discordjs/core";
import { RateLimitData, RateLimitError } from "@discordjs/rest";
import { sql } from "kysely";
import { ConfigManager } from "@config/ConfigManager.js";
import { GuildConfig } from "@config/GuildConfig.js";
import { guildRegistration } from "@handlers/Usage.js";
import { captureError } from "@lib/Utils.js";
import { client, database, log } from "@root/Runtime.js";

/**
 * How long a server's settings must stay the same before its commands are registered, in
 * milliseconds, so a burst of saves is one request.
 */
const SETTLE_MS = 5_000;

/**
 * The queue entry that removes the commands Repaint used to register for every server at once.
 */
const GLOBAL_COMMANDS = "global";

/**
 * Runs one registration at a time, so registering never takes much of the rate limit that
 * moderation needs. What Discord limits is set aside until it may be tried again, while the rest
 * carry on.
 */
export class RegistrationQueue {
	/** When each waiting entry may run, and whether someone's save is waiting on it. */
	private readonly _waiting = new Map<string, { readyAt: number; isSave: boolean }>();

	/** When the bot's shared rate limit lets anything run again. */
	private _pausedUntil = 0;
	private _isRunning = false;
	private _timer: NodeJS.Timeout | null = null;

	/**
	 * @param _register Registers one entry. A `RateLimitError` makes it wait and try again; any
	 * other failure drops it.
	 */
	public constructor(private readonly _register: (id: string) => Promise<void>) {}

	/**
	 * Adds an entry, or makes a waiting one wait for its settings to settle again.
	 *
	 * @param id The entry.
	 * @param isSave Whether someone just saved, which goes ahead of everything else.
	 */
	public add(id: string, isSave = false): void {
		const waiting = this._waiting.get(id);

		this._waiting.set(id, {
			// An entry Discord limited keeps waiting, however often its settings are saved.
			readyAt: Math.max(waiting?.readyAt ?? 0, Date.now() + SETTLE_MS),
			isSave: isSave || (waiting?.isSave ?? false)
		});
		this._arm();
	}

	/**
	 * Waits for the next entry that may run.
	 */
	private _arm(): void {
		if (this._isRunning) return;
		if (this._timer) clearTimeout(this._timer);
		this._timer = null;
		if (!this._waiting.size) return;

		const readyAt = Math.min(...Array.from(this._waiting.values(), entry => entry.readyAt));
		const delay = Math.max(readyAt, this._pausedUntil) - Date.now();

		this._timer = setTimeout(() => void this._run(), Math.max(0, delay));
		this._timer.unref();
	}

	/**
	 * Runs every entry that's ready, one after another.
	 */
	private async _run(): Promise<void> {
		this._isRunning = true;

		for (let id = this._next(); id !== null; id = this._next()) {
			const entry = this._waiting.get(id)!;
			this._waiting.delete(id);

			try {
				await this._register(id);
			} catch (error) {
				if (!(error instanceof RateLimitError)) {
					captureError(error, "Failed to register application commands.", {
						manager: "commands",
						guildId: id === GLOBAL_COMMANDS ? undefined : id
					});
					continue;
				}

				const retryAt = Date.now() + error.retryAfter;

				if (error.global) this._pausedUntil = retryAt;
				this._waiting.set(id, {
					readyAt: retryAt,
					isSave: entry.isSave || (this._waiting.get(id)?.isSave ?? false)
				});
			}
		}

		this._isRunning = false;
		this._arm();
	}

	/**
	 * Picks the entry to run now: a save when there is one, or else the one added first.
	 *
	 * @returns The entry, or null when none is ready.
	 */
	private _next(): string | null {
		const now = Date.now();
		if (now < this._pausedUntil) return null;

		let next: string | null = null;

		for (const [id, entry] of this._waiting) {
			if (entry.readyAt > now) continue;
			if (entry.isSave) return id;
			next ??= id;
		}

		return next;
	}
}

/**
 * What a server last registered.
 */
interface Deployment {
	readonly hash: string;
	readonly commandIds: Readonly<Record<string, Snowflake>>;
	readonly deployedAt: number;
}

/**
 * Registers each server's own commands: the built-in ones it has on, with the arguments it
 * requires, and its custom ones. A server whose commands didn't change costs no request.
 */
export class GuildCommandManager {
	/** What each loaded server last registered. */
	private static readonly _deployments = new Map<Snowflake, Deployment>();

	private static readonly _queue = new RegistrationQueue(id =>
		id === GLOBAL_COMMANDS
			? GuildCommandManager._removeGlobalCommands()
			: GuildCommandManager._register(id)
	);

	/**
	 * Gets the ID Discord gave a command in a server.
	 *
	 * @param guildId The server.
	 * @param commandName The command's canonical name.
	 * @returns The ID, or null when it isn't registered there yet.
	 */
	public static commandId(guildId: Snowflake, commandName: string): Snowflake | null {
		return this._deployments.get(guildId)?.commandIds[commandName] ?? null;
	}

	/**
	 * Loads what a server last registered, unless it's already known.
	 *
	 * @param guildId The server.
	 */
	public static async load(guildId: Snowflake): Promise<void> {
		if (this._deployments.has(guildId)) return;

		const row = await database
			.selectFrom("GuildApplicationCommandDeployment")
			.select(["command_hash", "command_ids", "deployed_at"])
			.where("application_id", "=", client.applicationId)
			.where("guild_id", "=", guildId)
			.executeTakeFirst();

		// A registration may have finished while this was read.
		if (row && !this._deployments.has(guildId))
			this._deployments.set(guildId, readDeployment(row));
	}

	/**
	 * Registers a server's commands soon, when they differ from what it last registered.
	 *
	 * @param config The server's current settings.
	 * @param isSave Whether someone just saved them.
	 */
	public static check(config: GuildConfig, isSave = false): void {
		const deployment = this._deployments.get(config.id);

		if (
			!deployment ||
			deployment.hash !== hashCommands(createCommands(config)) ||
			hasRejoinedSince(config.id, deployment.deployedAt)
		)
			this._queue.add(config.id, isSave);
	}

	/**
	 * Removes the old global commands, then checks every server the bot is in. Loading a server's
	 * settings checks it.
	 */
	public static async start(): Promise<void> {
		// First, since v1's commands would otherwise show until every server had its own.
		this._queue.add(GLOBAL_COMMANDS);

		for (const guildId of client.state.guilds.keys()) {
			try {
				await ConfigManager.getGuildConfig(guildId);
			} catch (error) {
				captureError(error, "Failed to check a server's commands.", {
					manager: "commands",
					guildId
				});
			}
		}
	}

	/**
	 * Decides whether a request Discord is limiting should fail instead of waiting. Registrations
	 * do, so the queue can move on to other servers.
	 *
	 * @param data The limited request.
	 * @returns Whether it's a registration.
	 */
	public static isRegistration(data: Pick<RateLimitData, "method" | "route">): boolean {
		return (
			data.method === "PUT" &&
			data.route.startsWith("/applications/") &&
			data.route.endsWith("/commands")
		);
	}

	/**
	 * Registers one server's commands when they changed.
	 *
	 * @remarks The advisory lock keeps two bots that overlap during a deploy from registering the
	 * same commands twice. The queue runs one at a time, so it holds one connection at most.
	 * @param guildId The server.
	 */
	private static async _register(guildId: Snowflake): Promise<void> {
		// Repaint may have left while the server waited its turn.
		if (!client.state.guilds.peek(guildId)) return;

		const config = await ConfigManager.getGuildConfig(guildId);
		const commands = createCommands(config);
		const hash = hashCommands(commands);

		const result = await database.transaction().execute(async transaction => {
			const lockKey = `${client.applicationId}:${guildId}`;

			await sql`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`.execute(
				transaction
			);

			const previous = await transaction
				.selectFrom("GuildApplicationCommandDeployment")
				.select(["command_hash", "command_ids", "deployed_at"])
				.where("application_id", "=", client.applicationId)
				.where("guild_id", "=", guildId)
				.executeTakeFirst();

			if (previous?.command_hash === hash) {
				const deployment = readDeployment(previous);

				if (!hasRejoinedSince(guildId, deployment.deployedAt))
					return { isNew: false, deployment };
			}

			const registered = await client.bulkOverwriteGuildApplicationCommands(
				client.applicationId,
				guildId,
				commands
			);
			const commandIds = Object.fromEntries(
				Array.from(registered.values(), command => [command.name, command.id])
			);
			const values = {
				command_hash: hash,
				commands,
				command_ids: commandIds,
				deployed_at: new Date()
			};

			await transaction
				.insertInto("GuildApplicationCommandDeployment")
				.values({ application_id: client.applicationId, guild_id: guildId, ...values })
				.onConflict(conflict =>
					conflict.columns(["application_id", "guild_id"]).doUpdateSet(values)
				)
				.executeTakeFirstOrThrow();

			return {
				isNew: true,
				deployment: { hash, commandIds, deployedAt: values.deployed_at.getTime() }
			};
		});

		this._deployments.set(guildId, result.deployment);

		if (result.isNew)
			log.info(
				{ component: "commands", guildId, count: commands.length },
				"Registered a server's commands."
			);
	}

	/**
	 * Removes the global commands once. Servers have their own, so both would show.
	 *
	 * @throws When they're v1's and the migrator hasn't saved their permissions, which Discord
	 * deletes with them.
	 */
	private static async _removeGlobalCommands(): Promise<void> {
		const hash = hashCommands([]);

		const isRemoved = await database.transaction().execute(async transaction => {
			await sql`SELECT pg_advisory_xact_lock(hashtextextended(${client.applicationId}, 0))`.execute(
				transaction
			);

			const previous = await transaction
				.selectFrom("ApplicationCommandDeployment")
				.select("command_hash")
				.where("application_id", "=", client.applicationId)
				.executeTakeFirst();

			if (previous?.command_hash === hash) return false;

			const registered = await client.fetchGlobalApplicationCommands(client.applicationId);
			const isFromV1 = [...registered.values()].some(command => command.name === "config");

			if (
				isFromV1 &&
				!(await transaction
					.selectFrom("ServerMigration")
					.select("guild_id")
					.limit(1)
					.executeTakeFirst())
			)
				throw new Error(
					"v1's commands are still registered, but the migrator hasn't run. Run it, then restart."
				);

			await client.bulkOverwriteGlobalApplicationCommands(client.applicationId, []);

			const values = {
				command_hash: hash,
				commands: [],
				command_ids: {},
				deployed_at: new Date()
			};

			await transaction
				.insertInto("ApplicationCommandDeployment")
				.values({ application_id: client.applicationId, ...values })
				.onConflict(conflict => conflict.column("application_id").doUpdateSet(values))
				.executeTakeFirstOrThrow();

			return true;
		});

		if (isRemoved) log.info({ component: "commands" }, "Removed the global commands.");
	}
}

/**
 * Builds everything a server should have registered.
 *
 * @param config The server's settings.
 * @returns The command bodies, in a stable order.
 */
function createCommands(config: GuildConfig): RESTPutAPIApplicationGuildCommandsJSONBody {
	return [...config.commands.values()]
		.filter(command => config.isCommandEnabled(command.name))
		.map(command => guildRegistration(command, config))
		.filter(command => command !== null)
		.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
}

/**
 * Checks whether Repaint joined a server after its commands were registered. Discord drops them
 * when it leaves, so they have to be registered again.
 *
 * @param guildId The server.
 * @param deployedAt When they were registered.
 * @returns Whether it left and came back.
 */
function hasRejoinedSince(guildId: Snowflake, deployedAt: number): boolean {
	const member = client.state.members.peek(`${guildId}:${client.user.id}`);

	return (member?.joinedAt?.getTime() ?? 0) > deployedAt;
}

/**
 * Reads a stored deployment.
 */
function readDeployment(row: {
	command_hash: string;
	command_ids: unknown;
	deployed_at: Date;
}): Deployment {
	return {
		hash: row.command_hash,
		commandIds: row.command_ids as Deployment["commandIds"],
		deployedAt: row.deployed_at.getTime()
	};
}

/**
 * Hashes command bodies the same way whatever order their keys are in.
 *
 * @param commands The command bodies.
 * @returns The SHA-256 hash.
 */
function hashCommands(commands: RESTPutAPIApplicationGuildCommandsJSONBody): string {
	const serialized = JSON.stringify(commands, (_key, nested: unknown) =>
		nested === null || typeof nested !== "object" || Array.isArray(nested)
			? nested
			: Object.fromEntries(
					Object.entries(nested).sort(([left], [right]) =>
						left < right ? -1 : left > right ? 1 : 0
					)
				)
	);

	return createHash("sha256").update(serialized).digest("hex");
}
