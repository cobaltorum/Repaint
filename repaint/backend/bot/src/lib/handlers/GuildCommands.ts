import { createHash } from "node:crypto";
import {
	APIApplicationCommandOption,
	ApplicationCommandOptionType,
	ApplicationCommandType,
	PermissionFlagsBits,
	RESTPostAPIApplicationCommandsJSONBody,
	RESTPutAPIApplicationGuildCommandsJSONBody
} from "@discordjs/core";
import {
	analyzeCustomCommand,
	CompiledCustomCommandStep,
	compileCustomCommandMessage,
	createConfigHash,
	CustomCommand as CustomCommandConfig,
	CustomCommandArgument,
	CustomCommandDoneTemplate,
	CustomCommandMessageDefaults,
	RawGuildConfig,
	CustomCommandMessageKind,
	PromptStep
} from "@repaint/config";
import {
	createExecutorMemberVariables,
	ResponseRenderResult,
	CompiledResponse,
	GuildResponseKey
} from "@repaint/responses";
import {
	ChatInputCommandInteraction,
	GuildChannel,
	GuildMessage,
	Member
} from "@repaint/discord-core";
import { CustomCommandRunStatus } from "@repaint/database";
import { sql } from "kysely";
import {
	ArgumentProblem,
	ArgumentResult,
	readInteractionArguments,
	readMessageArguments
} from "@lib/custom-commands/Arguments.js";
import {
	CommandReplier,
	InteractionReplier,
	MessageReplier
} from "@lib/custom-commands/Replies.js";
import { runCustomCommand, RunEntry } from "@lib/custom-commands/Runner.js";
import { claimCooldown, recordRun } from "@lib/custom-commands/Runs.js";
import { client, commandRegistry, log, database } from "@root/Runtime.js";
import { isDiscordNotFoundError } from "@lib/Utils.js";
import { GuildConfig } from "@config/GuildConfig.js";
import { Args } from "@handlers/Arguments.js";
import { Command } from "@handlers/Commands.js";
import { DeepReadonly } from "@config/ConfigManager.js";

/**
 * The Discord option type for each argument type.
 */
const OptionTypes: Record<CustomCommandArgument["type"], ApplicationCommandOptionType> = {
	string: ApplicationCommandOptionType.String,
	text: ApplicationCommandOptionType.String,
	integer: ApplicationCommandOptionType.Integer,
	number: ApplicationCommandOptionType.Number,
	boolean: ApplicationCommandOptionType.Boolean,
	user: ApplicationCommandOptionType.User,
	member: ApplicationCommandOptionType.User,
	channel: ApplicationCommandOptionType.Channel,
	role: ApplicationCommandOptionType.Role,
	duration: ApplicationCommandOptionType.String,
	choice: ApplicationCommandOptionType.String
};

/**
 * A command a server built from steps in its configuration.
 */
export class CustomCommand extends Command {
	/**
	 * The command's configuration.
	 */
	public readonly data: Readonly<CustomCommandConfig>;

	/**
	 * Replacement messages written as templates, compiled once, keyed by the message, or by the
	 * argument and the message.
	 */
	private readonly _messages: ReadonlyMap<string, CompiledResponse>;

	/**
	 * A hash of the command's definition. A paused run continues only while it matches.
	 */
	public readonly definitionHash: string;

	/**
	 * The compiled steps.
	 */
	private readonly _steps: readonly CompiledCustomCommandStep[];

	/**
	 * The slash command registered with Discord, or null for message-only commands.
	 */
	private readonly _registration: RESTPostAPIApplicationCommandsJSONBody;

	/**
	 * Compiles a custom command.
	 *
	 * @param data The validated command configuration.
	 * @throws When the configuration does not compile, which validation prevents.
	 */
	public constructor(data: Readonly<CustomCommandConfig>) {
		super({
			category: "Custom Commands",
			name: data.name,
			description: data.description,
			defaultAliases: data.aliases,
			examples: [""],
			flags: data.arguments
				.filter(argument => argument.flag)
				.map(argument => ({
					keys: argument.short ? [argument.name, argument.short] : [argument.name],
					parseValue: argument.type !== "boolean"
				}))
		});

		const analysis = analyzeCustomCommand(data as CustomCommandConfig);

		if (!analysis.steps)
			throw new Error(
				`Custom command "${data.name}" does not compile: ${analysis.diagnostics[0]?.message}`
			);

		this.data = data;
		this._steps = analysis.steps;
		this._messages = compileMessages(data as CustomCommandConfig);
		this.definitionHash = createConfigHash(data);
		this._registration = this._createRegistration();
	}

	/**
	 * The slash command body registered with Discord.
	 */
	public override get applicationCommand(): RESTPostAPIApplicationCommandsJSONBody {
		return this._registration;
	}

	/**
	 * How the command is used from messages, such as `review <member> [--silent]`.
	 */
	public get usage(): string {
		const parts = this.data.arguments.map(argument => {
			const name = argument.flag
				? `--${argument.name}${argument.type === "boolean" ? "" : ` <${argument.type}>`}`
				: argument.type === "text"
					? `${argument.name}...`
					: argument.name;

			return argument.required ? `<${name}>` : `[${name}]`;
		});

		return [this.name, ...parts].join(" ");
	}

	/**
	 * Runs the command from a slash command.
	 *
	 * @param interaction The interaction that ran it.
	 * @param config The server's configuration.
	 * @returns Null, since the run replies by itself.
	 */
	public async executeInteraction(
		interaction: ChatInputCommandInteraction<"guild">,
		config: GuildConfig
	): Promise<ResponseRenderResult | null> {
		const fetched = interaction.channelId
			? await client.fetchChannel(interaction.channelId).catch(error => {
					if (isDiscordNotFoundError(error)) return null;
					throw error;
				})
			: null;
		const channel = fetched?.isGuildBased() ? fetched : null;
		if (!channel) return null;

		const replier = new InteractionReplier({ interaction, config, commandName: this.name });

		await this._start({
			config,
			executor: interaction.member,
			channel,
			replier,
			readArguments: () => readInteractionArguments(this.data.arguments, interaction)
		});

		return null;
	}

	/**
	 * Runs the command from a message.
	 *
	 * @param message The message that ran it.
	 * @param args The parsed input.
	 * @param config The server's configuration.
	 * @returns Null, since the run replies by itself.
	 */
	public async executeMessage(
		message: GuildMessage,
		args: Args,
		config: GuildConfig
	): Promise<ResponseRenderResult | null> {
		const channel = message.channel?.isGuildBased() ? message.channel : null;
		if (!channel || !message.member) return null;

		const replier = new MessageReplier({ message, config, commandName: this.name });

		await this._start({
			config,
			executor: message.member,
			channel,
			replier,
			readArguments: () => readMessageArguments(this.data.arguments, args, message)
		});

		return null;
	}

	/**
	 * Checks permissions, arguments, and the cooldown, then runs the steps.
	 */
	private async _start(data: {
		config: GuildConfig;
		executor: Member;
		channel: GuildChannel;
		replier: CommandReplier;
		readArguments: () => Promise<ArgumentResult>;
	}): Promise<void> {
		const { config, executor, channel, replier } = data;
		const variables = { command_name: this.name, ...createExecutorMemberVariables(executor) };
		const end = async (
			status: CustomCommandRunStatus,
			response: ResponseRenderResult,
			message: string
		): Promise<void> => {
			if (response.status === "ready")
				await replier
					.send(response.body, { ephemeral: true, type: "error" })
					.catch(() => null);
			await replier
				.finish(() => this.renderMessage(config, "done", variables))
				.catch(() => null);
			this._record(config, executor, channel, status, message);
		};

		// Discord applies the permission requirement to slash commands, and the command manager
		// mirrors it for message commands, including the server's integration overrides.
		const result = await data.readArguments();
		if ("problem" in result)
			return end(
				CustomCommandRunStatus.InvalidArguments,
				this._renderArgumentProblem(config, result.problem, variables),
				`${result.problem.argument.name}: ${result.problem.message}`
			);

		// Members with a bypass role, such as staff, skip the cooldown.
		const cooldown = this.data.cooldown;
		const isBypassed = cooldown?.bypass_roles.some(roleId => executor.roles.includes(roleId));

		if (cooldown && !isBypassed) {
			const subjectId = { user: executor.id, channel: channel.id, guild: config.id }[
				cooldown.scope
			];
			const endsAt = await claimCooldown({
				guildId: config.id,
				commandName: this.name,
				subjectId,
				duration: cooldown.duration
			});

			if (endsAt !== null)
				return end(
					CustomCommandRunStatus.CooledDown,
					this.renderMessage(config, "cooldown", {
						...variables,
						cooldown_ends_timestamp: Math.ceil(endsAt / 1_000)
					}),
					"The command was on cooldown."
				);
		}

		await runCustomCommand({
			command: this.data as CustomCommandConfig,
			steps: this._steps,
			config,
			executor,
			channel,
			values: result.values,
			entry: { kind: "start" },
			replier,
			definitionHash: this.definitionHash,
			renderMessage: (kind, messageVariables) =>
				this.renderMessage(config, kind, messageVariables)
		});
	}

	/**
	 * Continues a paused or scheduled run.
	 *
	 * @param data The configuration, the member and channel, the saved variables, where to
	 *   continue, and where to reply.
	 */
	public async continueRun(data: {
		config: GuildConfig;
		executor: Member;
		channel: GuildChannel;
		values: Record<string, unknown>;
		loops?: Readonly<Record<string, number>>;
		entry: RunEntry;
		replier: CommandReplier;
	}): Promise<void> {
		await runCustomCommand({
			command: this.data as CustomCommandConfig,
			steps: this._steps,
			definitionHash: this.definitionHash,
			renderMessage: (kind, messageVariables) =>
				this.renderMessage(data.config, kind, messageVariables),
			...data
		});
	}

	/**
	 * Suggests keys of the table an argument autocompletes from.
	 *
	 * @param config The server's configuration.
	 * @param optionName The option being typed.
	 * @param typed What the member typed so far.
	 * @returns Up to 25 matching keys.
	 */
	public suggest(
		config: GuildConfig,
		optionName: string,
		typed: string
	): { name: string; value: string }[] {
		const argument = this.data.arguments.find(candidate => candidate.name === optionName);
		const table = config.tables.find(entry => entry.name === argument?.autocomplete);
		if (!table) return [];

		const query = typed.trim().toLowerCase();
		return table.entries
			.filter(entry => entry.key.toLowerCase().includes(query))
			.sort(
				(left, right) =>
					Number(!left.key.toLowerCase().startsWith(query)) -
					Number(!right.key.toLowerCase().startsWith(query))
			)
			.slice(0, 25)
			.map(entry => ({ name: entry.key.slice(0, 100), value: entry.key.slice(0, 100) }));
	}

	/**
	 * Finds a prompt step by its path, to read its buttons and forms.
	 *
	 * @param path The step's path, such as `steps.4`.
	 * @returns The prompt, or null when the path doesn't lead to one.
	 */
	public findPrompt(path: string): PromptStep | null {
		let current: unknown = this.data;
		for (const segment of path.split(".")) {
			if (current === null || typeof current !== "object") return null;
			current = (current as Record<string, unknown>)[segment];
		}

		const step = current as { type?: string } | null;
		return step?.type === "Prompt" ? (step as PromptStep) : null;
	}

	/**
	 * Renders the response for a missing or invalid argument.
	 */
	private _renderArgumentProblem(
		config: GuildConfig,
		problem: ArgumentProblem,
		variables: Record<string, unknown>
	): ResponseRenderResult {
		const prefix = config.data.commands.prefixes[0] ?? "/";
		const argumentVariables = {
			...variables,
			argument_name: problem.argument.name,
			argument_description: problem.argument.description,
			command_usage: `${prefix}${this.usage}`
		};

		return problem.kind === "missing"
			? this.renderMessage(config, "missing", argumentVariables, problem.argument)
			: this.renderMessage(
					config,
					"invalid",
					{ ...argumentVariables, argument_problem: problem.message },
					problem.argument
				);
	}

	/**
	 * Renders a message Repaint sends on the command's behalf: the argument's replacement, then
	 * the command's, then Repaint's default.
	 *
	 * @param config The server's configuration.
	 * @param kind The message.
	 * @param variables Every variable the message can use.
	 * @param argument The argument the message is about, for argument messages.
	 * @returns The rendered message.
	 */
	public renderMessage(
		config: GuildConfig,
		kind: CustomCommandMessageKind,
		variables: Record<string, unknown>,
		argument?: CustomCommandArgument
	): ResponseRenderResult {
		const replacement =
			argument && (kind === "missing" || kind === "invalid")
				? argument.messages[kind]
				: kind === "cooldown" || kind === "failed" || kind === "done"
					? this.data.messages[kind]
					: null;
		const key = `custom_commands.${this.name}.${kind}`;

		if (replacement && "response" in replacement)
			return config.render(replacement.response as GuildResponseKey, variables as never);

		if (replacement) {
			const compiled = this._messages.get(argument ? `${argument.name}.${kind}` : kind)!;
			return config.renderCustomCommandMessage(compiled, key, variables);
		}

		const fallback = CustomCommandMessageDefaults[kind];
		return fallback
			? config.render(fallback as GuildResponseKey, variables as never)
			: config.renderCustomCommandMessage(DoneMessage, key, variables);
	}

	/**
	 * Records a run that ended before any step ran.
	 */
	private _record(
		config: GuildConfig,
		executor: Member,
		channel: GuildChannel,
		status: CustomCommandRunStatus,
		message: string
	): void {
		recordRun({
			guildId: config.id,
			commandName: this.name,
			executorId: executor.id,
			executorName: executor.user.username,
			channelId: channel.id,
			status,
			message,
			stepPath: null,
			stepsRun: 0,
			durationMs: 0
		});
	}

	/**
	 * Combines the required permissions into Discord's bit field.
	 */
	private _permissionBits(): bigint {
		return this.data.permissions.reduce(
			(bits, permission) => bits | PermissionFlagsBits[permission],
			0n
		);
	}

	/**
	 * Builds the slash command body.
	 */
	private _createRegistration(): RESTPostAPIApplicationCommandsJSONBody {
		const bits = this._permissionBits();

		return {
			name: this.name,
			type: ApplicationCommandType.ChatInput,
			description: this.description,
			...(bits === 0n ? {} : { default_member_permissions: bits.toString() }),
			options: this.data.arguments.map(argument => createOption(argument))
		};
	}
}

/**
 * Builds the slash command option for an argument.
 *
 * @param argument The argument.
 * @returns The option body.
 */
function createOption(argument: CustomCommandArgument): APIApplicationCommandOption {
	const option: Record<string, unknown> = {
		name: argument.name,
		description: argument.description,
		type: OptionTypes[argument.type],
		required: argument.required
	};

	if (argument.type === "choice")
		option.choices = argument.choices.map(choice => ({
			name: choice.name,
			value: choice.value
		}));
	if (argument.autocomplete !== null) option.autocomplete = true;

	if (argument.type === "integer" || argument.type === "number") {
		if (argument.min !== null) option.min_value = argument.min;
		if (argument.max !== null) option.max_value = argument.max;
	}

	if (argument.type === "string" || argument.type === "text") {
		if (argument.min !== null) option.min_length = Math.max(0, Math.floor(argument.min));
		if (argument.max !== null) option.max_length = Math.min(6_000, Math.floor(argument.max));
	}

	return option as unknown as APIApplicationCommandOption;
}

/**
 * The plain reply sent when a slash command finishes without replying.
 */
const DoneMessage = compileCustomCommandMessage("done", CustomCommandDoneTemplate);

/**
 * Compiles the replacement messages written as templates.
 *
 * @param data The command.
 * @returns The compiled messages, keyed by the message, or by the argument and the message.
 */
function compileMessages(data: CustomCommandConfig): Map<string, CompiledResponse> {
	const messages = new Map<string, CompiledResponse>();

	for (const kind of ["cooldown", "failed", "done"] as const) {
		const message = data.messages[kind];
		if (message && "template" in message)
			messages.set(kind, compileCustomCommandMessage(kind, message.template));
	}

	for (const argument of data.arguments)
		for (const kind of ["missing", "invalid"] as const) {
			const message = argument.messages[kind];
			if (message && "template" in message)
				messages.set(
					`${argument.name}.${kind}`,
					compileCustomCommandMessage(kind, message.template)
				);
		}

	return messages;
}

export interface CompiledGuildCommands {
	/**
	 * Commands keyed only by their canonical application command names.
	 */
	readonly canonical: ReadonlyMap<string, Command>;

	/**
	 * Commands keyed by canonical names and message-command aliases.
	 */
	readonly messages: ReadonlyMap<string, Command>;

	/**
	 * The server's enabled custom commands.
	 */
	readonly custom: readonly CustomCommand[];
}

/**
 * Builds the canonical and message command lookups for one immutable guild configuration.
 *
 * @remarks Configured aliases replace a command's built-in aliases. An explicitly empty array
 * disables every alias while leaving the canonical command name available.
 * @param data The immutable guild configuration data.
 * @param customLimit How many custom commands, in order, the guild's tier runs. Later ones are paused.
 * @returns Canonical commands, message aliases, and the server's custom commands.
 * @throws When an alias conflicts with a command name or another effective alias.
 */
export function compileGuildCommands(
	data: DeepReadonly<RawGuildConfig>,
	customLimit: number
): CompiledGuildCommands {
	const canonical = new Map<string, Command>();
	const custom = data.commands.custom
		.slice(0, customLimit)
		.filter(command => command.enabled)
		.map(command => new CustomCommand(command as CustomCommandConfig));

	for (const command of commandRegistry.values()) {
		canonical.set(command.name, command);
	}

	for (const command of custom) {
		const existing = canonical.get(command.name);

		if (existing) {
			throw new Error(
				`Custom command "${command.name}" conflicts with "${existing.name}".`
			);
		}

		canonical.set(command.name, command);
	}

	for (const [commandName, override] of Object.entries(data.commands.overrides)) {
		if (override.aliases === undefined || canonical.has(commandName)) continue;

		throw new Error(`Aliases were configured for unknown command "${commandName}".`);
	}

	const messages = new Map(canonical);

	// Canonical commands only: the message map gains aliases while this loop runs.
	for (const command of canonical.values()) {
		const aliases = data.commands.overrides[command.name]?.aliases ?? command.defaultAliases;

		for (const alias of aliases) {
			const existing = messages.get(alias);

			if (existing) {
				throw new Error(
					`Message command alias "${alias}" for "${command.name}" conflicts with "${existing.name}".`
				);
			}

			messages.set(alias, command);
		}
	}

	return { canonical, messages, custom };
}

export class GuildCommandManager {
	/**
	 * The command hash and IDs this process last deployed or confirmed for each guild, so
	 * reloading an unchanged configuration skips the database round trip and lock.
	 */
	private static readonly _synchronized = new Map<
		string,
		{ readonly hash: string; readonly commandIds: Readonly<Record<string, string>> }
	>();

	/**
	 * Synchronizes one guild's custom slash commands with Discord.
	 *
	 * @remarks A PostgreSQL advisory lock prevents multiple Repaint processes from deploying the
	 * same guild configuration concurrently. Unchanged command bodies reuse the IDs stored by the
	 * last successful deployment.
	 * @param config The compiled guild configuration to synchronize.
	 */
	public static async synchronize(config: GuildConfig): Promise<void> {
		const commands = config.customCommands
			.map(command => command.applicationCommand)
			.filter(command => command !== null)
			.sort((left, right) =>
				left.name < right.name ? -1 : left.name > right.name ? 1 : 0
			) as RESTPutAPIApplicationGuildCommandsJSONBody;

		const commandHash = this._hashCommands(commands);
		const known = this._synchronized.get(config.id);

		if (known?.hash === commandHash) {
			config.setCustomCommandIds(known.commandIds);
			return;
		}

		const commandNames = commands.map(command => command.name);

		const result = await database.transaction().execute(async transaction => {
			const lockKey = `${client.applicationId}:${config.id}`;

			await sql`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`.execute(
				transaction
			);

			const previous = await transaction
				.selectFrom("GuildApplicationCommandDeployment")
				.select(["command_hash", "command_ids"])
				.where("application_id", "=", client.applicationId)
				.where("guild_id", "=", config.id)
				.executeTakeFirst();

			const previousIds = this._parseCommandIds(previous?.command_ids, commandNames);

			if (previous?.command_hash === commandHash && previousIds) {
				return { deployed: false, commandIds: previousIds };
			}

			if (!previous && commands.length === 0) {
				return { deployed: false, commandIds: {} };
			}

			const registered = await client.bulkOverwriteGuildApplicationCommands(
				client.applicationId,
				config.id,
				commands
			);

			const commandIds = Object.fromEntries(
				Array.from(registered.values(), command => [command.name, command.id])
			);

			await transaction
				.insertInto("GuildApplicationCommandDeployment")
				.values({
					application_id: client.applicationId,
					guild_id: config.id,
					command_hash: commandHash,
					commands,
					command_ids: commandIds
				})
				.onConflict(conflict =>
					conflict.columns(["application_id", "guild_id"]).doUpdateSet({
						command_hash: commandHash,
						commands,
						command_ids: commandIds,
						deployed_at: new Date()
					})
				)
				.executeTakeFirstOrThrow();

			return { deployed: true, commandIds };
		});

		config.setCustomCommandIds(result.commandIds);
		this._synchronized.set(config.id, { hash: commandHash, commandIds: result.commandIds });

		if (result.deployed) {
			log.info(
				{ component: "commands", guildId: config.id, count: commands.length },
				"Registered guild custom commands."
			);
		}
	}

	/**
	 * Produces a deterministic hash for a complete guild command deployment.
	 *
	 * @param commands The application command bodies to hash.
	 * @returns The SHA-256 hash of the command representation.
	 */
	private static _hashCommands(commands: RESTPutAPIApplicationGuildCommandsJSONBody): string {
		return createHash("sha256").update(this._stableStringify(commands)).digest("hex");
	}

	/**
	 * Serializes a value while sorting object keys and preserving array order.
	 *
	 * @param value The value to serialize.
	 * @returns A deterministic JSON representation.
	 */
	private static _stableStringify(value: unknown): string {
		return JSON.stringify(value, (_key, nested) => {
			if (nested === null || typeof nested !== "object" || Array.isArray(nested)) {
				return nested;
			}

			return Object.fromEntries(
				Object.entries(nested as Record<string, unknown>).sort(([left], [right]) =>
					left < right ? -1 : left > right ? 1 : 0
				)
			);
		});
	}

	/**
	 * Validates stored guild command IDs against the current command names.
	 *
	 * @param value The stored JSON command ID map.
	 * @param commandNames The names requiring IDs.
	 * @returns The validated ID map, or null when it cannot be reused.
	 */
	private static _parseCommandIds(
		value: unknown,
		commandNames: readonly string[]
	): Readonly<Record<string, string>> | null {
		if (value === null || typeof value !== "object" || Array.isArray(value)) return null;

		const commandIds = value as Record<string, unknown>;

		if (Object.keys(commandIds).length !== commandNames.length) return null;
		if (commandNames.some(name => typeof commandIds[name] !== "string")) return null;

		return commandIds as Readonly<Record<string, string>>;
	}
}
