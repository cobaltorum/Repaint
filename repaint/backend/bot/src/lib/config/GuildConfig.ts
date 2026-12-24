import {
	Snowflake,
	ApplicationCommandPermissionType,
	MessageFlags,
	PermissionFlagsBits,
	CreateInteractionDeferResponseOptions
} from "@discordjs/core";
import {
	RawGuildConfig,
	FREE_TIER,
	InfractionManagementNotification,
	TierId,
	TierLimitKey,
	ServerLimits,
	resolveLimits,
	commandMenu,
	isCommandEnabled,
	ThresholdMessageVariableDefinitions
} from "@repaint/config";
import {
	AutomodMessageRenderVariables,
	GuildResponseKey,
	ResponseAttachmentKey,
	ResponseRenderResult,
	ResponseRenderVariables,
	AutomodMessageVariableDefinitions,
	CommonResponseVariableDefinitions,
	ExecutorMemberVariableDefinitions,
	InfractionVariableDefinitions,
	ResponseTemplateCompilationError,
	TargetMemberVariableDefinitions,
	compileResponse,
	createCommonResponseVariables,
	getCompiledResponseDefault,
	getResponseDefinition,
	getResponseFormat,
	renderCompiledResponse,
	renderCompiledText,
	CompiledResponse,
	ResponseTextResult,
	TextResponseKey,
	ResponseType
} from "@repaint/responses";
import { ApplicationCommandPermission, GuildChannel, Member } from "@repaint/discord-core";
import { Collection } from "@discordjs/collection";
import { runningCommandUsage } from "@handlers/Usage.js";
import { InfractionAction, InfractionAction as InfractionActionValue } from "@repaint/database";
import { client } from "@root/Runtime.js";
import { BotErrorManager } from "@lib/BotErrors.js";
import { DeepReadonly } from "./ConfigManager.js";
import { compileGuildCommands, CustomCommand } from "@handlers/GuildCommands.js";
import { GuildCommandManager } from "@handlers/Registration.js";
import { TierState } from "@lib/Tiers.js";
import { Command } from "@handlers/Commands.js";
import GuildAutomod from "@config/GuildAutomod.js";

export class GuildResponses {
	/**
	 * Compiled guild overrides keyed by their stable response key.
	 */
	private readonly _compiledResponses: Readonly<
		Partial<Record<GuildResponseKey, CompiledResponse>>
	>;

	/**
	 * The built-in files the guild removed, keyed by response.
	 */
	private readonly _removedAttachments: Readonly<
		Partial<Record<GuildResponseKey, ReadonlySet<string>>>
	>;

	/**
	 * Compiled guild-authored automod messages keyed by their stable ID.
	 */
	private readonly _compiledAutomodMessages: ReadonlyMap<string, CompiledResponse>;

	/**
	 * Compiled messages indexed by punishment type, or by threshold, and action position.
	 */
	private readonly _compiledInfractionMessages = new Map<string, CompiledResponse>();

	/** The configuration the responses come from, which command usage depends on. */
	private readonly _data: DeepReadonly<RawGuildConfig>;

	/**
	 * Compiles the response plans for one guild snapshot.
	 *
	 * @param id The guild's ID.
	 * @param data The immutable guild configuration data.
	 * @param automodMessageLimit How many automod messages the guild's tier uses. Later ones are paused.
	 */
	public constructor(
		public readonly id: Snowflake,
		data: DeepReadonly<RawGuildConfig>,
		automodMessageLimit: number
	) {
		this._data = data;
		this._compiledResponses = compileOverrides(data);
		this._removedAttachments = Object.fromEntries(
			data.responses.overrides.flatMap(override =>
				override.removed_attachments?.length
					? [[override.key, new Set(override.removed_attachments)]]
					: []
			)
		);
		this._compiledAutomodMessages = GuildResponses._compileAutomodMessages(
			data,
			automodMessageLimit
		);
		for (const [punishment, actions] of Object.entries(data.infractions.actions)) {
			for (const [index, action] of actions.entries()) {
				if (action.type !== "CreateMessage") continue;

				this._compiledInfractionMessages.set(
					`${punishment}:${index}`,
					compileResponse(
						"normal",
						{
							...CommonResponseVariableDefinitions,
							...ExecutorMemberVariableDefinitions,
							...TargetMemberVariableDefinitions,
							...InfractionVariableDefinitions
						},
						action.template
					)
				);
			}
		}

		for (const threshold of data.infractions.thresholds)
			for (const [index, action] of threshold.actions.entries()) {
				if (action.type !== "CreateMessage" && action.type !== "DirectMessage")
					continue;

				this._compiledInfractionMessages.set(
					`threshold:${threshold.id}:${index}`,
					compileResponse(
						"normal",
						ThresholdMessageVariableDefinitions,
						action.template
					)
				);
			}
	}

	/**
	 * Renders a response using this immutable guild configuration snapshot.
	 *
	 * @param key The stable response definition key.
	 * @param variables The runtime variables required by the response definition.
	 * @returns A ready, skipped, or invalid response result.
	 */
	public render<Key extends GuildResponseKey>(
		key: Key,
		variables: ResponseRenderVariables<Key>
	): ResponseRenderResult {
		const response = this._compiledResponses[key] ?? getCompiledResponseDefault(key);
		return this._renderResponse(response, key, variables);
	}

	/**
	 * Renders a response's default, whatever the server replaced it with.
	 *
	 * @param key The stable response definition key.
	 * @param variables The runtime variables required by the response definition.
	 * @returns A ready, skipped, or invalid response result.
	 */
	public renderDefault<Key extends GuildResponseKey>(
		key: Key,
		variables: ResponseRenderVariables<Key>
	): ResponseRenderResult {
		return this._renderResponse(getCompiledResponseDefault(key), key, variables);
	}

	/**
	 * Renders a text response, the text of a file, using this guild configuration snapshot.
	 *
	 * @param key The stable response definition key.
	 * @param variables The runtime variables required by the response definition.
	 * @returns The rendered text, or why there is none, such as the guild turning the file off.
	 */
	public renderText<Key extends GuildResponseKey & TextResponseKey>(
		key: Key,
		variables: ResponseRenderVariables<Key>
	): ResponseTextResult {
		const response = this._compiledResponses[key] ?? getCompiledResponseDefault(key);

		return renderCompiledText(
			response,
			this.id,
			key,
			this._withCommonVariables(response, key, variables)
		);
	}

	/**
	 * Renders a text response's default, whatever the server replaced it with.
	 *
	 * @param key The stable response definition key.
	 * @param variables The runtime variables required by the response definition.
	 * @returns The rendered default text, or why there is none.
	 */
	public renderTextDefault<Key extends GuildResponseKey & TextResponseKey>(
		key: Key,
		variables: ResponseRenderVariables<Key>
	): ResponseTextResult {
		const response = getCompiledResponseDefault(key);

		return renderCompiledText(
			response,
			this.id,
			key,
			this._withCommonVariables(response, key, variables)
		);
	}

	/**
	 * Checks whether a response should send one of its built-in files.
	 *
	 * @param key The stable response definition key.
	 * @param attachment The built-in file's ID from the response definition.
	 * @returns Whether the file should be sent; true unless the guild turned it off.
	 */
	public hasAttachment<Key extends GuildResponseKey>(
		key: Key,
		attachment: ResponseAttachmentKey<Key>
	): boolean {
		return !this._removedAttachments[key]?.has(attachment);
	}

	/**
	 * Renders a guild-authored automod message.
	 *
	 * @param messageId The stable automod message ID.
	 * @param variables The automod match and target-member variables.
	 * @returns A ready, skipped, or invalid response, or null when the message does not exist.
	 */
	public renderAutomodMessage(
		messageId: string,
		variables: AutomodMessageRenderVariables
	): ResponseRenderResult | null {
		const response = this._compiledAutomodMessages.get(messageId);
		if (!response) return null;

		return this._renderResponse(response, `automod.${messageId}`, variables);
	}

	/**
	 * Renders a custom command's message, compiled when its configuration loaded.
	 *
	 * @param response The compiled message.
	 * @param key The diagnostic key, such as `custom_commands.review`.
	 * @param variables Every variable the message reads.
	 * @returns A ready, skipped, or invalid response.
	 */
	public renderCustomCommandMessage(
		response: CompiledResponse,
		key: string,
		variables: Readonly<Record<string, unknown>>
	): ResponseRenderResult {
		return this._renderResponse(response, key, variables);
	}

	/**
	 * Renders the precompiled message for one custom infraction action.
	 *
	 * @param data The punishment, action position, and infraction variables.
	 * @returns The rendered message, or null when the action has no compiled message.
	 */
	public renderInfractionActionMessage(data: {
		key: string;
		variables: Readonly<Record<string, unknown>>;
	}): ResponseRenderResult | null {
		const response = this._compiledInfractionMessages.get(data.key);
		return response
			? this._renderResponse(response, `infractions.actions.${data.key}`, data.variables)
			: null;
	}

	/**
	 * Renders one compiled response with common variables when they are used.
	 *
	 * @param response The compiled response plan.
	 * @param key The diagnostic and common-variable response key.
	 * @param variables The caller-provided response variables.
	 * @returns A ready, skipped, or invalid response result.
	 */
	private _renderResponse(
		response: CompiledResponse,
		key: string,
		variables: Readonly<Record<string, unknown>>
	): ResponseRenderResult {
		const result = renderCompiledResponse(
			response,
			this.id,
			key,
			this._withCommonVariables(response, key, variables)
		);

		// The message still sends; the server's error log says which response needs a length.
		if (result.status === "ready" && result.shortened)
			BotErrorManager.record({
				code: "response_shortened",
				guildId: this.id,
				operation: "Send a response that was too long for Discord.",
				responseKey: key
			});

		return result;
	}

	/**
	 * Adds the variables every response can read, when the response reads any of them.
	 *
	 * @param response The compiled response.
	 * @param key The stable response definition key.
	 * @param variables The runtime variables required by the response definition.
	 * @returns The variables to render with.
	 */
	private _withCommonVariables(
		response: CompiledResponse,
		key: string,
		variables: Readonly<Record<string, unknown>>
	): Readonly<Record<string, unknown>> {
		const usesCommonVariables = response.variableNames.some(name =>
			Object.hasOwn(CommonResponseVariableDefinitions, name)
		);

		if (!usesCommonVariables) return variables;

		const common = createCommonResponseVariables(
			this.id,
			client.state.guilds.get(this.id) ?? null,
			client.user,
			key
		);
		const usesUsage =
			response.variableNames.includes("command_usage") ||
			response.variableNames.includes("command_help");

		return {
			...variables,
			...common,
			...(usesUsage ? runningCommandUsage({ data: this._data }, client.user!.id) : {})
		};
	}

	/**
	 * Compiles every guild-authored automod message in a configuration snapshot.
	 *
	 * @param data The immutable guild configuration data.
	 * @param limit How many messages, in order, the guild's tier uses.
	 * @returns Compiled automod messages keyed by their stable ID.
	 */
	private static _compileAutomodMessages(
		data: DeepReadonly<RawGuildConfig>,
		limit: number
	): ReadonlyMap<string, CompiledResponse> {
		const compiled = new Map<string, CompiledResponse>();
		const count = Math.min(data.automod.messages.length, limit);

		for (let index = 0; index < count; index++) {
			const message = data.automod.messages[index]!;

			try {
				compiled.set(
					message.id,
					compileResponse(
						"normal",
						AutomodMessageVariableDefinitions,
						message.template
					)
				);
			} catch (error) {
				if (!(error instanceof ResponseTemplateCompilationError)) throw error;

				throw new ResponseTemplateCompilationError(
					`Automod message "${message.id}" could not be compiled: ${error.message}`,
					["automod", "messages", index, "template", ...error.path]
				);
			}
		}

		return compiled;
	}
}

/**
 * Compiles every response override in a guild configuration snapshot.
 *
 * @param data The immutable guild configuration data.
 * @returns Compiled response overrides keyed by response definition.
 */
function compileOverrides(
	data: DeepReadonly<RawGuildConfig>
): Readonly<Partial<Record<GuildResponseKey, CompiledResponse>>> {
	const compiled: Partial<Record<GuildResponseKey, CompiledResponse>> = Object.create(null);

	for (let index = 0; index < data.responses.overrides.length; index += 1) {
		const override = data.responses.overrides[index]!;
		const definition = getResponseDefinition(override.key);

		try {
			compiled[override.key] = compileResponse(
				definition.type,
				definition.variables,
				override.template,
				override.enabled,
				getResponseFormat(override.key)
			);
		} catch (error) {
			if (!(error instanceof ResponseTemplateCompilationError)) throw error;

			throw new ResponseTemplateCompilationError(
				`Response override "${override.key}" could not be compiled: ${error.message}`,
				["responses", "overrides", index, "template", ...error.path]
			);
		}
	}

	return compiled;
}

/**
 * Deferral options that do not request Discord's callback response resource.
 */
type InteractionResponseOptions = Omit<CreateInteractionDeferResponseOptions, "with_response"> & {
	/**
	 * Ensures the options select Client's response-less deferral overload.
	 */
	readonly with_response?: false;
};

export const NoChannelPermissionError = {
	/**
	 * The member lacks the guild-level Use Application Commands permission.
	 */
	Server: "Server",

	/**
	 * A Discord channel overwrite denies the Use Application Commands permission.
	 */
	Channel: "Channel",

	/**
	 * An integration overwrite disables this specific application command in the channel.
	 */
	OneCommand: "OneCommand",

	/**
	 * An application-wide integration overwrite disables commands in the channel.
	 */
	AllCommands: "AllCommands"
} as const;
export type NoChannelPermissionError =
	(typeof NoChannelPermissionError)[keyof typeof NoChannelPermissionError];

export class GuildConfig {
	/**
	 * Response plans compiled once for this snapshot.
	 */
	private readonly _responses: GuildResponses;

	/**
	 * The ID of the guild this configuration belongs to.
	 */
	public readonly id: Snowflake;

	/**
	 * The data for this guild's configuration.
	 */
	public readonly data: DeepReadonly<RawGuildConfig>;

	/**
	 * The guild's tier when the configuration was loaded.
	 */
	public readonly tier: TierId;

	/**
	 * When the tier may next change on its own, in milliseconds since the epoch. The configuration
	 * is reloaded after this time so an expired grant stops applying.
	 */
	public readonly tierValidUntil: number | null;

	/**
	 * The guild's value for every limit: its tier's, raised by its active overrides.
	 */
	public readonly limits: ServerLimits;

	/**
	 * The compiled automod rules for this configuration snapshot.
	 */
	public readonly automod: GuildAutomod;

	/**
	 * The application command permissions cache for this guild.
	 */
	public readonly permissions: Collection<Snowflake, ApplicationCommandPermission[]>;

	/**
	 * Whether the complete application command permission set has been fetched from Discord.
	 */
	private _applicationCommandPermissionsLoaded = false;

	/**
	 * The in-flight application command permission request, if one exists.
	 */
	private _applicationCommandPermissionsLoad: Promise<void> | null = null;

	/**
	 * Message commands keyed by canonical name and their effective guild aliases.
	 */
	private readonly _messageCommands: ReadonlyMap<string, Command>;

	/**
	 * Commands keyed by their canonical application command names.
	 */
	private readonly _commands: ReadonlyMap<string, Command>;

	/**
	 * The server's enabled custom commands.
	 */
	private readonly _customCommands: readonly CustomCommand[];

	/**
	 * Constructs a new GuildConfig instance.
	 *
	 * @param id The ID of the guild this configuration belongs to.
	 * @param data The data for this guild's configuration.
	 */
	public constructor(
		id: Snowflake,
		data: RawGuildConfig,
		tier: TierState = { tier: FREE_TIER, validUntil: null, limits: resolveLimits(FREE_TIER) }
	) {
		this.id = id;
		this.tier = tier.tier;
		this.tierValidUntil = tier.validUntil;
		this.limits = tier.limits;
		this.permissions = new Collection();
		this.data = deepFreeze(structuredClone(data));
		this.automod = new GuildAutomod(id, this.data.automod, this.data.dictionaries, {
			rules: this.limit("automod_rules"),
			nameRules: this.limit("automod_name_rules")
		});
		this._responses = new GuildResponses(id, this.data, this.limit("automod_messages"));

		const commands = compileGuildCommands(this.data, this.limit("custom_commands"));

		this._commands = commands.canonical;
		this._messageCommands = commands.messages;
		this._customCommands = commands.custom;
	}

	/**
	 * The effective built-in and custom commands, keyed by canonical name.
	 */
	/**
	 * Gets one of the guild's limits.
	 *
	 * @param key The limit.
	 * @returns The limit's value: its tier's, raised by any active override.
	 */
	public limit(key: TierLimitKey): number {
		return this.limits[key];
	}

	/**
	 * Gets a number setting, lowered to the tier's limit when the saved value is higher.
	 *
	 * @param key The limit that caps the setting.
	 * @param value The saved value.
	 * @returns The value the bot uses.
	 */
	public clamp(key: TierLimitKey, value: number): number {
		return Math.min(value, this.limit(key));
	}

	/**
	 * The custom command tables the guild's tier uses, each cut to the tier's entry limit. Tables
	 * and entries past the limits stay saved but paused.
	 */
	public get tables(): DeepReadonly<RawGuildConfig["commands"]["tables"]> {
		const entryLimit = this.limit("custom_command_table_entries");

		return this.data.commands.tables
			.slice(0, this.limit("custom_command_tables"))
			.map(table =>
				table.entries.length > entryLimit
					? { ...table, entries: table.entries.slice(0, entryLimit) }
					: table
			);
	}

	public get commands(): ReadonlyMap<string, Command> {
		return this._commands;
	}

	/**
	 * The server's enabled custom commands, registered as guild commands.
	 */
	public get customCommands(): readonly CustomCommand[] {
		return this._customCommands;
	}

	/**
	 * Resolves an application command by its canonical name.
	 *
	 * @param name The canonical application command name.
	 * @returns The matching global or guild-scoped command.
	 */
	public resolveApplicationCommand(name: string): Command | undefined {
		return this._commands.get(name);
	}

	/**
	 * Resolves a message command by its canonical name or an effective guild alias.
	 *
	 * @param name The command name or alias to resolve.
	 * @returns The matching command, or undefined when no command uses the name.
	 */
	public resolveMessageCommand(name: string): Command | undefined {
		return this._messageCommands.get(name);
	}

	/**
	 * Checks whether a member may execute an application command.
	 *
	 * @remarks This mirrors Discord's command access rules so the same permissions can be used
	 * for an equivalent message command. Administrators always pass, user overwrites take
	 * precedence over role overwrites, and an allow from any applicable role wins over role
	 * denies. A command that isn't registered has no overwrites of its own, so the application's
	 * overwrites and the command's default permission decide. Whether it's on is checked apart.
	 * @param member The guild member whose access should be checked.
	 * @param commandName The local name or alias of the command.
	 * @returns Whether the member may execute the command.
	 */
	public async canExecuteApplicationCommand(
		member: Member,
		commandName: string
	): Promise<boolean> {
		if (member.permissions.has(PermissionFlagsBits.Administrator)) return true;

		const command = this.resolveMessageCommand(commandName);

		if (!command?.applicationCommand) return false;

		await this._loadApplicationCommandPermissions();

		const rawDefaultPermissions = command.applicationCommand.default_member_permissions;
		const defaultPermissions =
			rawDefaultPermissions === undefined || rawDefaultPermissions === null
				? null
				: BigInt(rawDefaultPermissions);
		const hasDefaultPermissions =
			defaultPermissions === null
				? true
				: defaultPermissions !== 0n && member.permissions.has(defaultPermissions);

		const permissions =
			this._commandPermissions(command.name) ?? this.permissions.get(client.applicationId);

		if (!permissions) return hasDefaultPermissions;

		const memberPermission = resolveMemberCommandPermission(permissions, member);

		return memberPermission ?? hasDefaultPermissions;
	}

	/**
	 * Checks whether an application command may be used in a guild channel.
	 *
	 * @remarks This check is intentionally separate from member command permissions so callers
	 * can report whether Discord denied application commands at the server, channel, individual
	 * command, or application-wide level.
	 * @param member The guild member whose channel permissions should be checked.
	 * @param channel The guild channel where the command will run.
	 * @param commandName The local name or alias of the command.
	 * @returns True when the channel permits the command, otherwise the reason it is denied.
	 */
	public async canExecuteApplicationCommandInChannel(
		member: Member,
		channel: GuildChannel,
		commandName: string
	): Promise<true | NoChannelPermissionError> {
		if (member.permissions.has(PermissionFlagsBits.Administrator)) return true;

		if (!member.permissions.has(PermissionFlagsBits.UseApplicationCommands)) {
			return NoChannelPermissionError.Server;
		}

		if (!channel.permissionsFor(member).has(PermissionFlagsBits.UseApplicationCommands)) {
			return NoChannelPermissionError.Channel;
		}

		const command = this.resolveMessageCommand(commandName);
		if (!command?.applicationCommand) return true;

		await this._loadApplicationCommandPermissions();

		const commandPermissions = this._commandPermissions(command.name);
		const permissions = commandPermissions ?? this.permissions.get(client.applicationId);
		if (!permissions) return true;

		const channelPermission = resolveChannelCommandPermission(permissions, this.id, channel);

		if (channelPermission !== false) return true;

		return commandPermissions
			? NoChannelPermissionError.OneCommand
			: NoChannelPermissionError.AllCommands;
	}

	/**
	 * Gets the overwrites this guild set for one command.
	 *
	 * @param commandName The command's canonical name.
	 * @returns The overwrites, or undefined when it has none or isn't registered.
	 */
	private _commandPermissions(commandName: string): ApplicationCommandPermission[] | undefined {
		const id = GuildCommandManager.commandId(this.id, commandName);

		return id === null ? undefined : this.permissions.get(id);
	}

	/**
	 * Updates one cached application command permission set from a gateway event.
	 *
	 * @param commandId The command or application ID the overwrites belong to.
	 * @param permissions The complete replacement permission set.
	 */
	public setApplicationCommandPermissions(
		commandId: Snowflake,
		permissions: ApplicationCommandPermission[]
	): void {
		this.permissions.set(commandId, permissions);
	}

	/**
	 * Loads this guild's application command permissions once, sharing an in-flight request
	 * between concurrent command checks.
	 */
	private async _loadApplicationCommandPermissions(): Promise<void> {
		if (this._applicationCommandPermissionsLoaded) return;
		if (this._applicationCommandPermissionsLoad) {
			await this._applicationCommandPermissionsLoad;
			return;
		}

		this._applicationCommandPermissionsLoad = client
			.fetchGuildApplicationCommandsPermissions(client.applicationId, this.id)
			.then(permissions => {
				this.permissions.clear();

				for (const [commandId, entry] of permissions) {
					this.permissions.set(commandId, entry.permissions);
				}

				this._applicationCommandPermissionsLoaded = true;
			})
			.finally(() => {
				this._applicationCommandPermissionsLoad = null;
			});

		await this._applicationCommandPermissionsLoad;
	}

	/**
	 * Renders a response using this immutable guild configuration snapshot.
	 *
	 * @param key The stable response definition key.
	 * @param variables The runtime variables required by the response definition.
	 * @returns A ready, skipped, or invalid response result.
	 */
	public render<Key extends GuildResponseKey>(
		key: Key,
		variables: ResponseRenderVariables<Key>
	): ResponseRenderResult {
		return this._responses.render(key, variables);
	}

	/**
	 * Renders a response's default, whatever the server replaced it with.
	 *
	 * @param key The stable response definition key.
	 * @param variables The runtime variables required by the response definition.
	 * @returns A ready, skipped, or invalid response result.
	 */
	public renderDefault<Key extends GuildResponseKey>(
		key: Key,
		variables: ResponseRenderVariables<Key>
	): ResponseRenderResult {
		return this._responses.renderDefault(key, variables);
	}

	/**
	 * Renders a text response, the text of a file, using this guild configuration snapshot.
	 *
	 * @param key The stable response definition key.
	 * @param variables The runtime variables required by the response definition.
	 * @returns The rendered text, or why there is none, such as the guild turning the file off.
	 */
	public renderText<Key extends GuildResponseKey & TextResponseKey>(
		key: Key,
		variables: ResponseRenderVariables<Key>
	): ResponseTextResult {
		return this._responses.renderText(key, variables);
	}

	/**
	 * Renders a text response's default, whatever the server replaced it with.
	 *
	 * @param key The stable response definition key.
	 * @param variables The runtime variables required by the response definition.
	 * @returns The rendered default text, or why there is none.
	 */
	public renderTextDefault<Key extends GuildResponseKey & TextResponseKey>(
		key: Key,
		variables: ResponseRenderVariables<Key>
	): ResponseTextResult {
		return this._responses.renderTextDefault(key, variables);
	}

	/**
	 * Checks whether a response should send one of its built-in files.
	 *
	 * @param key The stable response definition key.
	 * @param attachment The built-in file's ID from the response definition.
	 * @returns Whether the file should be sent; true unless the guild turned it off.
	 */
	public hasResponseAttachment<Key extends GuildResponseKey>(
		key: Key,
		attachment: ResponseAttachmentKey<Key>
	): boolean {
		return this._responses.hasAttachment(key, attachment);
	}

	/**
	 * Renders a custom command's compiled message.
	 *
	 * @param response The compiled message.
	 * @param key The diagnostic key, such as `custom_commands.review`.
	 * @param variables Every variable the message reads.
	 * @returns A ready, skipped, or invalid response.
	 */
	public renderCustomCommandMessage(
		response: CompiledResponse,
		key: string,
		variables: Readonly<Record<string, unknown>>
	): ResponseRenderResult {
		return this._responses.renderCustomCommandMessage(response, key, variables);
	}

	/**
	 * Renders a guild-authored automod message.
	 *
	 * @param messageId The stable automod message ID.
	 * @param variables The automod match and target-member variables.
	 * @returns A ready, skipped, or invalid response, or null when the message does not exist.
	 */
	public renderAutomodMessage(
		messageId: string,
		variables: AutomodMessageRenderVariables
	): ResponseRenderResult | null {
		return this._responses.renderAutomodMessage(messageId, variables);
	}

	/**
	 * Renders the precompiled message for one custom infraction action.
	 *
	 * @param data The punishment, action position, and infraction variables.
	 * @returns The rendered message, or null when the action has no compiled message.
	 */
	public renderInfractionActionMessage(data: {
		key: string;
		variables: Readonly<Record<string, unknown>>;
	}): ResponseRenderResult | null {
		return this._responses.renderInfractionActionMessage(data);
	}

	/**
	 * Checks whether a command's interaction responses should be ephemeral. Those of menu commands
	 * always are, so nobody in the channel sees who was looked up or punished.
	 *
	 * @param commandName The shared command name.
	 * @returns Whether the guild configured ephemeral interaction responses.
	 */
	public isEphemeral(commandName: string): boolean {
		if (commandMenu(commandName)) return true;

		const custom = this._customCommands.find(command => command.name === commandName);

		return (
			this.data.commands.overrides[commandName]?.ephemeral ??
			custom?.data.ephemeral ??
			this.data.commands.ephemeral
		);
	}

	/**
	 * Checks whether a command is enabled, and so registered. Buttons and the dashboard do what
	 * some commands do without depending on this.
	 *
	 * @param commandName The canonical command name.
	 * @returns Whether the command may be executed.
	 */
	public isCommandEnabled(commandName: string): boolean {
		return isCommandEnabled(commandName, this.data);
	}

	/**
	 * Gets the delay before deleting a message-command invocation.
	 *
	 * @param commandName The canonical command name.
	 * @returns The deletion delay in milliseconds, or null when the input should be retained.
	 */
	public inputDeleteAfterMs(commandName: string): number | null {
		const custom = this._customCommands.find(command => command.name === commandName);
		if (custom) return custom.data.delete_input_after;

		return this.data.commands.overrides[commandName]?.delete_input_after ?? null;
	}

	/**
	 * Gets the delay before deleting a command response.
	 *
	 * @param commandName The canonical command name.
	 * @returns The deletion delay in milliseconds, or null when the output should be retained.
	 */
	public outputDeleteAfterMs(commandName: string): number | null {
		const custom = this._customCommands.find(command => command.name === commandName);
		if (custom) return custom.data.delete_output_after;

		return this.data.commands.overrides[commandName]?.delete_output_after ?? null;
	}

	/**
	 * Gets the deletion delay for a rendered command response.
	 *
	 * @remarks Error responses always use the guild-wide error deletion setting. Normal responses
	 * use the command-specific output deletion setting.
	 * @param commandName The canonical command name.
	 * @param responseType The semantic type of the rendered response.
	 * @returns The deletion delay in milliseconds, or null when the response should be retained.
	 */
	public responseDeleteAfterMs(commandName: string, responseType: ResponseType): number | null {
		return responseType === "error"
			? this.errorDeleteAfterMs
			: this.outputDeleteAfterMs(commandName);
	}

	/**
	 * Creates Client-compatible options for deferring an interaction response.
	 *
	 * @param commandName The shared command name.
	 * @returns Deferral options containing the guild's configured visibility.
	 */
	public interactionResponseOptions(commandName: string): InteractionResponseOptions {
		return this.isEphemeral(commandName) ? { flags: MessageFlags.Ephemeral } : {};
	}

	/**
	 * Checks whether an infraction action requires a reason in this guild.
	 *
	 * @param action The infraction action to inspect.
	 * @returns Whether handlers must require a reason for the action.
	 */
	public requiresReason(action: InfractionActionValue): boolean {
		return this.data.infractions.enforce_reason_on.includes(action);
	}

	/**
	 * Checks whether an infraction target should receive a notification.
	 *
	 * @param action The infraction action to inspect.
	 * @returns Whether handlers should notify the target of the action.
	 */
	public shouldNotifyTarget(action: InfractionActionValue): boolean {
		return this.data.infractions.notify_target_on.includes(action);
	}

	/**
	 * Checks whether an infraction-management action should notify its target.
	 *
	 * @param notification The management notification to inspect.
	 * @returns Whether handlers should notify the affected user.
	 */
	public shouldNotifyInfractionManagement(
		notification: InfractionManagementNotification
	): boolean {
		return this.data.infractions.notify_target_on_management.includes(notification);
	}

	/**
	 * Gets the configured default expiration for an infraction action.
	 *
	 * @param action The infraction action to inspect.
	 * @returns The configured duration string, or null when the action has no default expiration.
	 */
	public defaultExpirationFor(action: InfractionActionValue): string | null {
		switch (action) {
			case InfractionAction.Warn:
				return this.data.infractions.defaults.warning_expiration;

			case InfractionAction.Mute:
				return this.data.infractions.defaults.mute_expiration;

			case InfractionAction.Ban:
				return this.data.infractions.defaults.ban_expiration;

			default:
				return null;
		}
	}

	/**
	 * Gets the deletion delay for error responses.
	 *
	 * @returns The delay in milliseconds, or null when errors should remain visible.
	 */
	public get errorDeleteAfterMs(): number | null {
		return this.data.responses.error_delete_after_ms;
	}

	/**
	 * Checks whether Repaint should track native Discord punishment events.
	 *
	 * @returns Whether native punishment tracking is enabled.
	 */
	public get tracksNativePunishments(): boolean {
		return this.data.infractions.track_native_punishments;
	}
}

/**
 * Resolves user and role application command overwrites for a member.
 *
 * @param permissions The applicable command permission overwrites.
 * @param member The member whose access should be resolved.
 * @returns The explicit member decision, or null when the command default should apply.
 */
function resolveMemberCommandPermission(
	permissions: readonly ApplicationCommandPermission[],
	member: Member
): boolean | null {
	const userPermission = permissions.find(
		permission =>
			permission.type === ApplicationCommandPermissionType.User &&
			permission.id === member.id
	);

	if (userPermission) return userPermission.permission;

	let hasRoleAllow = false;
	let hasRoleDeny = false;

	for (const permission of permissions) {
		if (permission.type !== ApplicationCommandPermissionType.Role) continue;
		if (permission.id !== member.guildId && !member.roles.includes(permission.id)) continue;

		if (permission.permission) hasRoleAllow = true;
		else hasRoleDeny = true;
	}

	if (hasRoleAllow) return true;
	if (hasRoleDeny) return false;

	return null;
}

/**
 * Resolves application command overwrites for a channel.
 *
 * @remarks Thread checks use their parent channel because Discord applies a channel's command
 * permissions to every thread it contains.
 * @param permissions The applicable command permission overwrites.
 * @param guildId The guild containing the channel.
 * @param channel The channel where the command will run.
 * @returns The explicit channel decision, or null when no channel restriction applies.
 */
function resolveChannelCommandPermission(
	permissions: readonly ApplicationCommandPermission[],
	guildId: Snowflake,
	channel: GuildChannel
): boolean | null {
	const permissionChannelId = channel.isThread() ? channel.parentId : channel.id;
	const channelPermission = permissions.find(
		permission =>
			permission.type === ApplicationCommandPermissionType.Channel &&
			permission.id === permissionChannelId
	);

	if (channelPermission) return channelPermission.permission;

	const allChannelsId = (BigInt(guildId) - 1n).toString();
	const allChannelsPermission = permissions.find(
		permission =>
			permission.type === ApplicationCommandPermissionType.Channel &&
			permission.id === allChannelsId
	);

	return allChannelsPermission?.permission ?? null;
}

/**
 * Recursively freezes an object graph owned by one configuration snapshot.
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
