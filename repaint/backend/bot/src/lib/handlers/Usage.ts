import { AsyncLocalStorage } from "node:async_hooks";
import {
	APIApplicationCommandOption,
	ApplicationCommandOptionType,
	ApplicationCommandType,
	RESTPutAPIApplicationGuildCommandsJSONBody
} from "@discordjs/core";
import { GuildConfig } from "@config/GuildConfig.js";
import { Command } from "@handlers/Commands.js";

/** One command in the list a server registers. */
type GuildCommandBody = RESTPutAPIApplicationGuildCommandsJSONBody[number];

/** The part of a server's configuration that usage depends on. */
type UsageConfig = Pick<GuildConfig, "data">;

/**
 * The command being run, so its responses can show how to use it.
 */
interface RunningCommand {
	readonly command: Command;
	/** Whether it was run from a message, rather than as a slash command. */
	readonly isMessage: boolean;
}

const running = new AsyncLocalStorage<RunningCommand>();

/**
 * Runs a command, remembering it for the responses it renders.
 *
 * @param command The command.
 * @param isMessage Whether it was run from a message.
 * @param execute Runs it.
 * @returns What running it returns.
 */
export function runCommand<Result>(
	command: Command,
	isMessage: boolean,
	execute: () => Result
): Result {
	return running.run({ command, isMessage }, execute);
}

/**
 * The first configured message prefix, or the bot's mention when there's none.
 *
 * @param config The server's configuration.
 * @param botId The bot's ID.
 * @returns The prefix.
 */
export function commandPrefix(config: UsageConfig, botId: string): string {
	return config.data.commands.prefixes[0] ?? `<@${botId}> `;
}

/**
 * How to use the running command, the way it was run, for the `command_usage` and
 * `command_help` response variables. Both are null outside a command.
 *
 * @param config The server's configuration.
 * @param botId The bot's ID.
 * @returns The variables.
 */
export function runningCommandUsage(
	config: UsageConfig,
	botId: string
): { command_usage: string | null; command_help: string | null } {
	const current = running.getStore();
	if (!current) return { command_usage: null, command_help: null };

	const { command, isMessage } = current;
	const prefix = commandPrefix(config, botId);
	const usage = formatUsage({ command, config, prefix, message: isMessage }).join("\n");

	return {
		command_usage: usage || null,
		command_help: isMessage
			? `${prefix}help ${command.name}`
			: `/help command:${command.name}`
	};
}

/**
 * Formats a command's usage for one way of running it: one line per subcommand, with `<required>`
 * and `[optional]` arguments.
 *
 * @param data The command, the server's configuration, its message prefix, and whether to describe
 * the message form rather than the slash command.
 * @returns The usage lines, or none when it can't be run that way.
 */
export function formatUsage(data: {
	readonly command: Command;
	readonly config: UsageConfig;
	readonly prefix: string;
	readonly message: boolean;
}): string[] {
	const { command, config, prefix, message } = data;
	const registration = command.applicationCommand;
	const chatInput =
		registration &&
		(registration.type === undefined ||
			registration.type === ApplicationCommandType.ChatInput);
	const declared = chatInput
		? requireOptions(registration.options ?? [], command.name, config)
		: [];
	// A message's arguments stay in the order they're read in.
	const options = message ? declared : requiredFirst(declared);

	if (!message) {
		if (chatInput) return usageLines({ command, path: `/${command.name}`, options, message });
		if (!registration) return [];

		const menu = registration.type === ApplicationCommandType.User ? "Member" : "Message";
		return [`${menu} menu → Apps → ${command.name}`];
	}

	if (!command.executeMessage) return [];
	if (command.name === "help") return [`${prefix}help [command]`];
	if (command.messageUsage) return [`${prefix}${command.name} ${command.messageUsage}`];

	return usageLines({ command, path: `${prefix}${command.name}`, options, message });
}

/**
 * Builds a command's registration for one server, with the arguments its settings require.
 *
 * @param command The command.
 * @param config The server's configuration.
 * @returns The command body, or null when it's only a message command.
 */
export function guildRegistration(command: Command, config: UsageConfig): GuildCommandBody | null {
	if (!command.applicationCommand) return null;

	// Discord takes these only for global commands. A server's own commands work nowhere else.
	const {
		contexts: _contexts,
		integration_types: _types,
		...registration
	} = command.applicationCommand;

	if (!("options" in registration) || !registration.options)
		return registration as GuildCommandBody;

	return {
		...registration,
		options: requiredFirst(requireOptions(registration.options, command.name, config))
	} as GuildCommandBody;
}

/**
 * Checks whether a server's settings require an argument that's optional by default. Running the
 * command checks the same settings.
 *
 * @param commandName The command.
 * @param option The argument's name.
 * @param data The server's settings.
 * @returns Whether it's required.
 */
function isRequiredByServer(
	commandName: string,
	option: string,
	data: UsageConfig["data"]
): boolean {
	if (option === "expiration")
		return commandName === "mute" && data.infractions.defaults.mute_expiration === null;
	if (option !== "reason") return false;
	if (commandName === "lock") return data.lockdown.enforce_reason;
	if (commandName === "request") return data.ban_requests.enforce_submission_reason;

	return data.infractions.enforce_reason_on.some(action => action.toLowerCase() === commandName);
}

/**
 * Marks the options a server requires, in subcommands too.
 *
 * @param options The options.
 * @param commandName The command they belong to.
 * @param config The server's configuration.
 * @returns The options, in the same order.
 */
function requireOptions(
	options: readonly APIApplicationCommandOption[],
	commandName: string,
	config: UsageConfig
): APIApplicationCommandOption[] {
	return options.map(option => {
		if ("options" in option && option.options)
			return {
				...option,
				options: requireOptions(option.options, commandName, config)
			} as APIApplicationCommandOption;

		return isRequiredByServer(commandName, option.name, config.data)
			? ({ ...option, required: true } as APIApplicationCommandOption)
			: option;
	});
}

/**
 * Moves required options ahead of optional ones, as Discord insists, in subcommands too.
 *
 * @param options The options.
 * @returns The options, otherwise in the same order.
 */
function requiredFirst(
	options: readonly APIApplicationCommandOption[]
): APIApplicationCommandOption[] {
	return options
		.map(option =>
			"options" in option && option.options
				? ({
						...option,
						options: requiredFirst(option.options)
					} as APIApplicationCommandOption)
				: option
		)
		.sort((left, right) => Number(isRequired(right)) - Number(isRequired(left)));
}

/**
 * Checks whether an option is marked as required.
 */
function isRequired(option: APIApplicationCommandOption): boolean {
	return "required" in option && option.required === true;
}

/**
 * Expands registered subcommands and renders required and optional argument notation.
 * Message flag names come from the parser metadata rather than a separate help registry.
 *
 * @param data The current registration branch and the transport being described.
 * @returns One usage line for each executable registration branch.
 */
function usageLines(data: {
	/**
	 * The command supplying message flag metadata.
	 */
	command: Command;

	/**
	 * The command path accumulated through subcommand groups.
	 */
	path: string;

	/**
	 * The registered options belonging to the current branch.
	 */
	options: readonly APIApplicationCommandOption[];

	/**
	 * Whether to format message flags instead of application options.
	 */
	message: boolean;
}): string[] {
	const branches = data.options.filter(
		option =>
			option.type === ApplicationCommandOptionType.Subcommand ||
			option.type === ApplicationCommandOptionType.SubcommandGroup
	);

	if (branches.length) {
		return branches.flatMap(option =>
			usageLines({
				...data,
				path: `${data.path} ${option.name}`,
				options: "options" in option ? (option.options ?? []) : []
			})
		);
	}

	// A message has its files attached, not typed.
	const options = data.message
		? data.options.filter(option => option.type !== ApplicationCommandOptionType.Attachment)
		: data.options;
	const argumentsList = options.map(option => {
		const flag = data.message
			? data.command.flags.find(flag => flag.keys.includes(option.name))
			: undefined;
		const name = flag
			? `--${flag.keys[0]}${flag.parseValue ? ` <${option.name}>` : ""}`
			: option.name;

		return isRequired(option) ? `<${name}>` : `[${name}]`;
	});

	if (data.message) {
		const registration = data.command.applicationCommand;
		const declared = new Set(
			registration && "options" in registration
				? optionNames(registration.options ?? [])
				: []
		);

		for (const flag of data.command.flags) {
			if (data.options.some(option => flag.keys.includes(option.name))) continue;
			// A flag standing for another subcommand's option belongs to that subcommand only.
			if (flag.keys.some(key => declared.has(key))) continue;
			argumentsList.push(`[--${flag.keys[0]}${flag.parseValue ? " <value>" : ""}]`);
		}
	}

	return [[data.path, ...argumentsList].join(" ")];
}

/**
 * Lists every option name in a command's registration, through subcommands and groups.
 *
 * @param options The registered options.
 * @returns The names.
 */
function optionNames(options: readonly APIApplicationCommandOption[]): string[] {
	return options.flatMap(option => [
		option.name,
		...("options" in option ? optionNames(option.options ?? []) : [])
	]);
}
