import fs from "node:fs";
import YAML from "yaml";
import { Snowflake } from "@discordjs/core";
import {
	RawUserConfig,
	DefaultGuildConfig,
	DefaultUserConfig,
	GlobalConfigSchema,
	GuildConfigSchema,
	UserConfigSchema,
	GlobalConfig,
	RawGuildConfig
} from "@repaint/config";
import {
	ResponseRenderResult,
	ResponseRenderVariables,
	UserResponseKey,
	ResponseTemplateCompilationError,
	compileResponse,
	renderCompiledResponse,
	CompiledResponse,
	CommonResponseVariableDefinitions,
	createCommonResponseVariables,
	getCompiledResponseDefault,
	getResponseDefaultTemplate,
	getResponseDefinition
} from "@repaint/responses";
import { sql } from "kysely";
import { fromZodError } from "zod-validation-error";
import { encode } from "@msgpack/msgpack";
import { env } from "@root/Env.js";
import { client, log, automod, database, gatewayRedis } from "@root/Runtime.js";
import { BotErrorManager } from "@lib/BotErrors.js";
import { readYamlFile } from "@lib/Utils.js";
import { GuildCommandManager } from "@handlers/Registration.js";
import { TierManager } from "@lib/Tiers.js";
import { GuildConfig } from "./GuildConfig.js";

/**
 * An immutable configuration value, including its nested objects and arrays.
 */
export type DeepReadonly<Value> = Value extends readonly (infer Item)[]
	? readonly DeepReadonly<Item>[]
	: Value extends object
		? { readonly [Key in keyof Value]: DeepReadonly<Value[Key]> }
		: Value;

export class UserConfig {
	/**
	 * The Discord ID of the user who owns this configuration.
	 */
	public readonly id: Snowflake;

	/**
	 * The immutable user configuration data.
	 */
	public readonly data: DeepReadonly<RawUserConfig>;

	/**
	 * Compiled user response overrides keyed by response definition.
	 */
	private readonly _compiledResponses: Readonly<
		Partial<Record<UserResponseKey, CompiledResponse>>
	>;

	/**
	 * Constructs a user configuration snapshot and compiles its response override.
	 *
	 * @param id The Discord ID of the user who owns the configuration.
	 * @param data The validated user configuration data.
	 */
	public constructor(id: Snowflake, data: RawUserConfig) {
		this.id = id;
		this.data = deepFreeze(structuredClone(data));
		this._compiledResponses = compileOverrides(this.data);
	}

	/**
	 * Renders a user-owned response in the guild where it was triggered.
	 *
	 * @param key The user-owned response key.
	 * @param guildId The guild where the response was triggered.
	 * @param variables The runtime variables required by the response.
	 * @returns A ready, skipped, or invalid response result.
	 */
	public render<Key extends UserResponseKey>(
		key: Key,
		guildId: Snowflake,
		variables: ResponseRenderVariables<Key>
	): ResponseRenderResult {
		const response = this._compiledResponses[key] ?? getCompiledResponseDefault(key);
		const usesCommonVariables = response.variableNames.some(name =>
			Object.hasOwn(CommonResponseVariableDefinitions, name)
		);

		if (!usesCommonVariables) {
			return renderCompiledResponse(response, guildId, key, variables);
		}

		const common = createCommonResponseVariables(
			guildId,
			client.state.guilds.get(guildId) ?? null,
			client.user,
			key
		);

		return renderCompiledResponse(response, guildId, key, { ...variables, ...common });
	}
}

/**
 * Compiles every response override in a user configuration snapshot.
 *
 * @param data The immutable user configuration data.
 * @returns Compiled response overrides keyed by user-owned response definition.
 */
function compileOverrides(
	data: DeepReadonly<RawUserConfig>
): Readonly<Partial<Record<UserResponseKey, CompiledResponse>>> {
	const compiled: Partial<Record<UserResponseKey, CompiledResponse>> = Object.create(null);
	const override = data.highlights.notification;

	if (override === null) return compiled;

	const key = "highlights.notification";
	const definition = getResponseDefinition(key);

	try {
		compiled[key] = compileResponse(
			definition.type,
			definition.variables,
			override.template ?? getResponseDefaultTemplate(key),
			override.enabled
		);
	} catch (error) {
		if (!(error instanceof ResponseTemplateCompilationError)) throw error;

		throw new ResponseTemplateCompilationError(
			`Highlight notification override could not be compiled: ${error.message}`,
			["highlights", "notification", "template", ...error.path]
		);
	}

	return compiled;
}

/**
 * Recursively freezes an object graph owned by one user configuration snapshot.
 *
 * @param value The cloned configuration value to freeze.
 * @returns The deeply frozen value.
 */
function deepFreeze<Value>(value: Value): DeepReadonly<Value> {
	if (value !== null && typeof value === "object") {
		for (const child of Object.values(value)) deepFreeze(child);

		Object.freeze(value);
	}

	return value as DeepReadonly<Value>;
}

/**
 * The maximum number of user configurations retained by one process.
 */
const MaximumCachedUserConfigs = 50_000;

export class ConfigManager {
	/**
	 * The global confguration object loaded from the config file.
	 */
	public static global: GlobalConfig;

	/**
	 * A collection of computed guild configurations, keyed by guild ID.
	 */
	public static guilds: Map<Snowflake, GuildConfig> = new Map();

	/**
	 * A collection of computed user configurations, keyed by user ID.
	 */
	public static users: Map<Snowflake, UserConfig> = new Map();

	/**
	 * User configuration loads currently in progress, keyed by user ID.
	 */
	private static _userLoads: Map<Snowflake, Promise<UserConfig>> = new Map();

	/**
	 * Guild configuration loads in progress, so concurrent messages share one database read.
	 */
	private static _guildLoads: Map<Snowflake, Promise<GuildConfig>> = new Map();

	/**
	 * How many times each guild's configuration was invalidated. A load only caches its result
	 * when no invalidation happened while it ran, so it can't cache data older than a save.
	 */
	private static _guildGenerations: Map<Snowflake, number> = new Map();

	/**
	 * Invalidates a cached guild configuration.
	 *
	 * @param id The ID of the guild whose configuration changed.
	 * @returns Whether a cached configuration was removed.
	 */
	public static invalidateGuildConfig(id: Snowflake): boolean {
		this._guildGenerations.set(id, (this._guildGenerations.get(id) ?? 0) + 1);
		this._guildLoads.delete(id);

		const invalidated = this.guilds.delete(id);
		if (!invalidated) return false;

		void automod.deleteGuild(id).catch(error => {
			log.warn(
				{ component: "automod", err: error, guildId: id },
				"Could not remove an invalidated automod configuration."
			);
		});

		return true;
	}

	/**
	 * Invalidates a cached user configuration.
	 *
	 * @param id The ID of the user whose configuration changed.
	 * @returns Whether a cached configuration was removed.
	 */
	public static invalidateUserConfig(id: Snowflake): boolean {
		return this.users.delete(id);
	}

	/**
	 * Loads the global configuration from the config file.
	 *
	 * @returns A promise that resolves when the configuration is loaded.
	 */
	public static async loadGlobalConfig(): Promise<void> {
		log.info({ component: "config" }, "Loading global configuration...");

		// prettier-ignore
		if (!env.REPAINT_CONFIG && !fs.existsSync("repaint.config.yml"))
			throw new Error("Repaint's global configuration file is missing.");

		let rawConfig: GlobalConfig;

		try {
			// Hosts that can't mount the file, such as Railway, pass its contents in REPAINT_CONFIG.
			rawConfig = env.REPAINT_CONFIG
				? (YAML.parse(env.REPAINT_CONFIG) as GlobalConfig)
				: readYamlFile<GlobalConfig>("repaint.config.yml");
		} catch (error) {
			throw new Error("Repaint's global configuration file could not be parsed.", {
				cause: error
			});
		}

		const parseResult = GlobalConfigSchema.safeParse(rawConfig);

		if (!parseResult.success) {
			throw new Error(
				`Repaint's global configuration is invalid: ${fromZodError(parseResult.error).toString()}`
			);
		}

		this.global = parseResult.data;
		log.info({ component: "config" }, "Successfully loaded global configuration.");
	}

	/**
	 * Retrieves the configuration for a specific guild.
	 *
	 * @param id The ID of the guild to load the configuration for.
	 * @param force Whether to force a reload of the configuration from the database, bypassing the cache.
	 * @returns The guild configuration object.
	 */
	public static async getGuildConfig(
		id: Snowflake,
		force = false
	): Promise<GuildConfig> {
		if (!force) {
			const existing = this.guilds.get(id);
			const isTierCurrent =
				existing?.tierValidUntil === null ||
				Date.now() < (existing?.tierValidUntil ?? 0);

			if (existing && isTierCurrent) return existing;

			const active = this._guildLoads.get(id);
			if (active) return active;
		}

		const load = this._loadGuildConfig(id).finally(() => {
			if (this._guildLoads.get(id) === load) this._guildLoads.delete(id);
		});

		this._guildLoads.set(id, load);
		return load;
	}

	/**
	 * Loads, validates, and caches one guild configuration from the database.
	 *
	 * @param id The ID of the guild to load the configuration for.
	 * @returns The guild configuration object.
	 */
	private static async _loadGuildConfig(id: Snowflake): Promise<GuildConfig> {
		const generation = this._guildGenerations.get(id) ?? 0;
		const [tier, existing] = await Promise.all([
			TierManager.getState(id),
			database.selectFrom("Config").select("data").where("id", "=", id).executeTakeFirst(),
			GuildCommandManager.load(id)
		]);

		let stored = existing;

		if (!stored) {
			stored = await database
				.insertInto("Config")
				.values({ id, data: DefaultGuildConfig })
				.onConflict(conflict => conflict.column("id").doNothing())
				.returning("data")
				.executeTakeFirst();

			stored ??= await database
				.selectFrom("Config")
				.select("data")
				.where("id", "=", id)
				.executeTakeFirstOrThrow();
		}

		const { data } = stored;

		const result = GuildConfigSchema.safeParse(data);

		if (!result.success) {
			BotErrorManager.record({
				code: "invalid_configuration",
				guildId: id,
				operation: "Load the saved guild configuration."
			});

   log.error({ err: result.error, msg: "Failed to load the saved configuration.", id });

			// Its commands stay registered, because it didn't choose the defaults.
			const config = new GuildConfig(id, DefaultGuildConfig, tier);

			this._cacheGuildConfig(id, config, generation);

			return config;
		}

		let config: GuildConfig;

		try {
			config = new GuildConfig(id, result.data, tier);
			GuildCommandManager.check(config);
		} catch (error) {
			log.error(
				{ component: "config", err: error, guildId: id },
				"Guild configuration could not be compiled. Using the defaults."
			);

			config = new GuildConfig(id, DefaultGuildConfig, tier);
		}

		this._cacheGuildConfig(id, config, generation);
		return config;
	}

	/**
	 * Caches a loaded guild configuration unless it was invalidated while loading.
	 *
	 * @param id The guild.
	 * @param config The loaded configuration.
	 * @param generation The guild's invalidation count when the load started.
	 */
	private static _cacheGuildConfig(
		id: Snowflake,
		config: GuildConfig,
		generation: number
	): void {
		if ((this._guildGenerations.get(id) ?? 0) !== generation) return;

		this.guilds.set(id, config);
		this._publishMediaSettings(config);
	}

	/**
	 * Tells the media service whether a guild keeps transcripts and its largest saved file, so it
	 * buffers and trims attachments to fit. A guild it has no settings for gets the Swatch limit.
	 *
	 * @param config The guild's configuration.
	 */
	private static _publishMediaSettings(config: GuildConfig): void {
		const settings = encode([config.data.transcripts.enabled, config.limit("media_file_bytes")]);

		void gatewayRedis
			.set(`${env.GATEWAY_NAMESPACE}:media:guild:${config.id}`, Buffer.from(settings))
			.catch((error: unknown) =>
				log.warn(
					{ component: "config", err: error, guildId: config.id },
					"Could not publish the guild's media settings."
				)
			);
	}

	/**
	 * Persists and caches a guild configuration.
	 *
	 * @param id The ID of the guild whose configuration should be saved.
	 * @param data The complete raw guild configuration to persist.
	 * @returns The validated and cached guild configuration.
	 */
	public static async setGuildConfig(id: Snowflake, data: RawGuildConfig): Promise<GuildConfig> {
		const parsed = GuildConfigSchema.parse(data);
		const config = new GuildConfig(id, parsed, await TierManager.getState(id));

		await database.transaction().execute(async transaction => {
			await transaction
				.insertInto("Config")
				.values({ id, data: parsed })
				.onConflict(conflict => conflict.column("id").doUpdateSet({ data: parsed }))
				.executeTakeFirstOrThrow();

			await sql`SELECT pg_notify('config_updated', ${id})`.execute(transaction);
		});

		GuildCommandManager.check(config, true);

		// Loads that started before this save must not replace it.
		this._guildGenerations.set(id, (this._guildGenerations.get(id) ?? 0) + 1);
		this._guildLoads.delete(id);
		this.guilds.set(id, config);
		return config;
	}

	/**
	 * Retrieves the configuration belonging to one Discord user.
	 *
	 * @remarks Missing rows use the default configuration without creating database records.
	 * This keeps passive notification recipients from producing empty configuration rows.
	 * @param id The Discord user ID whose configuration should be loaded.
	 * @param force Whether to bypass the in-process cache.
	 * @returns The validated user configuration snapshot.
	 */
	public static async getUserConfig(id: Snowflake, force = false): Promise<UserConfig> {
		if (!force) {
			const existing = this.users.get(id);
			if (existing) return existing;
		}

		const active = this._userLoads.get(id);
		if (active) return active;

		const load = this._loadUserConfig(id).finally(() => {
			this._userLoads.delete(id);
		});

		this._userLoads.set(id, load);
		return load;
	}

	/**
	 * Loads and validates one user configuration from the database.
	 *
	 * @param id The Discord user ID whose configuration should be loaded.
	 * @returns The validated user configuration snapshot.
	 */
	private static async _loadUserConfig(id: Snowflake): Promise<UserConfig> {
		const stored = await database
			.selectFrom("UserConfig")
			.select("data")
			.where("id", "=", id)
			.executeTakeFirst();

		if (!stored) {
			const config = new UserConfig(id, DefaultUserConfig);

			this._cacheUserConfig(config);
			return config;
		}

		const result = UserConfigSchema.safeParse(stored.data);

		if (!result.success) {
			log.error(
				{
					component: "config",
					userId: id,
					validation: fromZodError(result.error).toString()
				},
				"User configuration is invalid. Using the defaults."
			);

			const config = new UserConfig(id, DefaultUserConfig);

			this._cacheUserConfig(config);
			return config;
		}

		let config: UserConfig;

		try {
			config = new UserConfig(id, result.data);
		} catch (error) {
			log.error(
				{ component: "config", err: error, userId: id },
				"User response configuration could not be compiled. Using the defaults."
			);

			config = new UserConfig(id, DefaultUserConfig);
		}

		this._cacheUserConfig(config);
		return config;
	}

	/**
	 * Persists a Discord user's configuration and invalidates distributed caches.
	 *
	 * @param id The Discord user ID whose configuration should be saved.
	 * @param data The complete raw user configuration to persist.
	 * @returns The validated user configuration.
	 */
	public static async setUserConfig(id: Snowflake, data: RawUserConfig): Promise<UserConfig> {
		const parsed = UserConfigSchema.parse(data);
		const config = new UserConfig(id, parsed);

		await database.transaction().execute(async transaction => {
			await transaction
				.insertInto("UserConfig")
				.values({ id, data: parsed })
				.onConflict(conflict => conflict.column("id").doUpdateSet({ data: parsed }))
				.executeTakeFirstOrThrow();

			await sql`SELECT pg_notify('user_config_updated', ${id})`.execute(transaction);
		});

		this.invalidateUserConfig(id);
		return config;
	}

	/**
	 * Caches one user configuration while enforcing the process memory bound.
	 *
	 * @param config The user configuration to retain.
	 */
	private static _cacheUserConfig(config: UserConfig): void {
		this.users.delete(config.id);
		this.users.set(config.id, config);

		while (this.users.size > MaximumCachedUserConfigs) {
			const oldest = this.users.keys().next().value;
			if (oldest === undefined) break;

			this.users.delete(oldest);
		}
	}
}
