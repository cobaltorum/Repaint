import {
	ApplicationCommandOptionType,
	ApplicationCommandType,
	ApplicationIntegrationType,
	InteractionContextType,
	RESTPostAPIApplicationCommandsJSONBody
} from "@discordjs/core";
import { ResponseRenderResult } from "@repaint/responses";
import {
	ChatInputCommandInteraction,
	GuildChannel,
	GuildMessage,
	Member
} from "@repaint/discord-core";
import { GuildConfig } from "@config/GuildConfig.js";
import { Args } from "@handlers/Arguments.js";
import { Command } from "@handlers/Commands.js";
import { commandPrefix, formatUsage } from "@handlers/Usage.js";

interface HelpData {
	/**
	 * The requested command or effective alias, or null for the command list.
	 */
	readonly name: string | null;

	/**
	 * The member whose command access is checked before displaying help.
	 */
	readonly member: Member;

	/**
	 * The channel where the requested commands would be executed.
	 */
	readonly channel: GuildChannel;

	/**
	 * The guild configuration supplying aliases and custom commands.
	 */
	readonly config: GuildConfig;
}

export default class Help extends Command {
	public constructor() {
		super({
			name: "help",
			description: "View available commands, aliases, and usage examples.",
			examples: ["", "warn"]
		});
	}

	/**
	 * Registers optional command lookup alongside the categorized command list.
	 *
	 * @returns The guild-only application command definition.
	 */
	public registerApplicationCommand(): RESTPostAPIApplicationCommandsJSONBody {
		return {
			name: this.name,
			description: this.description,
			type: ApplicationCommandType.ChatInput,
			contexts: [InteractionContextType.Guild],
			integration_types: [ApplicationIntegrationType.GuildInstall],
			options: [
				{
					name: "command",
					description: "The command name or configured message alias.",
					type: ApplicationCommandOptionType.String,
					max_length: 100
				}
			]
		};
	}

	public async executeInteraction(
		interaction: ChatInputCommandInteraction<"guild">,
		config: GuildConfig
	): Promise<ResponseRenderResult> {
		if (!interaction.channelId) return config.render("help.not_found", {});

		const channel = await this.client.fetchChannel(interaction.channelId);
		if (!channel.isGuildBased()) return config.render("help.not_found", {});

		return this._execute({
			name: interaction.options.getString("command"),
			member: interaction.member,
			channel,
			config
		});
	}

	public executeMessage(
		message: GuildMessage,
		args: Args,
		config: GuildConfig
	): Promise<ResponseRenderResult> {
		const input = args.restString()?.trim() ?? null;

		return this._execute({
			name: input,
			member: message.member!,
			channel: message.channel as GuildChannel,
			config
		});
	}

	/**
	 * Resolves help against the guild's effective registry and Discord permission rules.
	 * Commands are grouped by category after checking member and channel access.
	 *
	 * @param data The request and the guild context used for access checks.
	 * @returns The categorized list, command details, or an unavailable-command response.
	 */
	private async _execute(data: HelpData): Promise<ResponseRenderResult> {
		const { config, member, channel } = data;

		const prefix = commandPrefix(config, this.client.user!.id);

		if (data.name) {
			const name = data.name.trim().replace(/^\//, "").toLowerCase();
			const command =
				config.resolveMessageCommand(name) ??
				[...config.commands.values()].find(
					command => command.name.toLowerCase() === name
				);

			if (!command || !(await Help._canView({ command, config, member, channel }))) {
				return config.render("help.not_found", {});
			}

			return Help._renderCommand({ command, config, prefix });
		}

		const commands: Command[] = [];

		for (const command of config.commands.values()) {
			if (await Help._canView({ command, config, member, channel }))
				commands.push(command);
		}

		commands.sort((left, right) => left.name.localeCompare(right.name));

		const categories = new Map<string, string[]>();
		const names = ["Moderation", "Utility", "Custom Commands"];

		for (const name of names) categories.set(name, []);

		for (const command of commands) {
			const category = categories.get(command.category) ?? [];
			category.push(`\`${command.name}\``);
			categories.set(command.category, category);
		}

		const fields: { name: string; commands: string }[] = [];

		for (const [name, commands] of categories) {
			let value = "";

			for (const command of commands) {
				if (value.length + command.length + 2 > 1_024) {
					fields.push({ name, commands: value });
					value = "";
				}

				value += `${value ? ", " : ""}${command}`;
			}

			if (value) fields.push({ name, commands: value });
		}

		return config.render("help.list", {
			help_prefix: prefix,
			help_categories: fields,
			help_commands: commands.map(command => ({
				name: command.name,
				category: command.category,
				description: command.description,
				aliases: command.executeMessage
					? Help._aliases(command, config).join(", ")
					: "",
				custom: command.category === "Custom Commands"
			}))
		});
	}

	/**
	 * Checks both member and channel permissions without exposing disabled commands.
	 *
	 * @param data The command and the current guild context.
	 * @returns Whether the member can use the command in this channel.
	 */
	private static async _canView(
		data: Omit<HelpData, "name"> & { command: Command }
	): Promise<boolean> {
		const { command, config, member, channel } = data;

		if (!config.isCommandEnabled(command.name)) return false;
		if (!(await config.canExecuteApplicationCommand(member, command.name))) return false;

		return (
			(await config.canExecuteApplicationCommandInChannel(
				member,
				channel,
				command.name
			)) === true
		);
	}

	/**
	 * Reads replacement guild aliases, including an explicitly empty alias list.
	 *
	 * @param command The command whose message aliases are displayed.
	 * @param config The effective guild configuration.
	 * @returns The aliases currently recognized by the message command parser.
	 */
	private static _aliases(command: Command, config: GuildConfig): readonly string[] {
		return config.data.commands.overrides[command.name]?.aliases ?? command.defaultAliases;
	}

	/**
	 * Builds details from registration metadata and the custom punishment configuration.
	 *
	 * @param data The resolved command, guild configuration, and message prefix.
	 * @returns The customizable detail response with separate application and message usage.
	 */
	private static _renderCommand(data: {
		/**
		 * The canonical command whose metadata is displayed.
		 */
		command: Command;

		/**
		 * The configuration supplying aliases and custom punishment details.
		 */
		config: GuildConfig;

		/**
		 * The first configured message prefix or the bot mention.
		 */
		prefix: string;
	}): ResponseRenderResult {
		const { command, config, prefix } = data;

		const registration = command.applicationCommand;
		// A custom command describes its first punishment, as punishment commands used to.
		const custom = config.data.commands.custom.find(entry => entry.name === command.name);
		const punishment = custom?.steps.find(step => step.type === "Punish");
		const fixed = (text: string | undefined): string | null =>
			text && !text.includes("${") ? text : null;
		const applicationUsage = formatUsage({ command, config, prefix, message: false });
		const messageUsage = formatUsage({ command, config, prefix, message: true });

		const examplePrefix = command.executeMessage
			? `${prefix}${command.name}`
			: `/${command.name}`;

		const examples =
			registration?.type === ApplicationCommandType.Message ||
			registration?.type === ApplicationCommandType.User
				? applicationUsage
				: command.examples.map(
						example => `${examplePrefix}${example ? ` ${example}` : ""}`
					);

		return config.render("help.command", {
			help_command: command.name,
			help_description: command.description,
			help_aliases: command.executeMessage
				? Help._aliases(command, config).join(", ")
				: "",
			help_application_usage: applicationUsage.join("\n"),
			help_message_usage: messageUsage.join("\n"),
			help_examples: examples.join("\n"),
			help_custom: custom !== undefined,
			help_action: punishment?.action ?? "",
			help_reason: fixed(punishment?.reason),
			help_duration: fixed(punishment?.duration)
		});
	}
}
