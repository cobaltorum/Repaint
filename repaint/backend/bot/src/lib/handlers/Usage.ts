import { AsyncLocalStorage } from "node:async_hooks";
import {
	APIApplicationCommandOption,
	ApplicationCommandOptionType,
	ApplicationCommandType
} from "@discordjs/core";
import { GuildConfig } from "@config/GuildConfig.js";
import { Command } from "@handlers/Commands.js";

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
	const options = chatInput ? (registration.options ?? []) : [];

	if (!message) {
		if (chatInput)
			return usageLines({ command, config, path: `/${command.name}`, options, message });
		return registration ? [`Message menu → Apps → ${command.name}`] : [];
	}

	if (!command.executeMessage) return [];
	if (command.name === "help") return [`${prefix}help [command]`];

	return usageLines({ command, config, path: `${prefix}${command.name}`, options, message });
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
	 * The guild's configured reason and expiration requirements.
	 */
	config: UsageConfig;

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
		let required = "required" in option && option.required === true;

		if (
			option.name === "reason" &&
			data.config.data.infractions.enforce_reason_on.some(
				action => action.toLowerCase() === data.command.name
			)
		) {
			required = true;
		}

		if (
			option.name === "expiration" &&
			data.command.name === "mute" &&
			data.config.data.infractions.defaults.mute_expiration === null
		) {
			required = true;
		}

		return required ? `<${name}>` : `[${name}]`;
	});

	if (data.message) {
		for (const flag of data.command.flags) {
			if (data.options.some(option => flag.keys.includes(option.name))) continue;
			argumentsList.push(`[--${flag.keys[0]}${flag.parseValue ? " <value>" : ""}]`);
		}
	}

	return [[data.path, ...argumentsList].join(" ")];
}
