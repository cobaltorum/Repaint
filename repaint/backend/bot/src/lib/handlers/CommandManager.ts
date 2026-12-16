import { MessageFlags, PermissionFlagsBits } from "@discordjs/core";
import { RawFile } from "@discordjs/rest";
import {
	ResponseReadyResult,
	ResponseRenderResult,
	createExecutorMemberVariables
} from "@repaint/responses";
import {
	ApplicationCommandInteraction,
	AutocompleteInteraction,
	GuildMessage
} from "@repaint/discord-core";
import { Collection } from "@discordjs/collection";
import { BuiltInCommandDefinitions } from "@repaint/config";
import { commandRegistry, log, client } from "@root/Runtime.js";
import { loadHandlers, Command, CommandResponse } from "@handlers/Commands.js";
import { captureError } from "@lib/Utils.js";
import { GuildConfig, NoChannelPermissionError } from "@config/GuildConfig.js";
import { ConfigManager } from "@config/ConfigManager.js";
import { CustomCommand } from "@handlers/GuildCommands.js";
import { Args } from "@handlers/Arguments.js";
import { runCommand } from "@handlers/Usage.js";
import { env } from "@root/Env.js";

export class CommandManager {
	/**
	 * The commands that have been registered with the manager.
	 */
	public static readonly cache: Collection<string, Command> = commandRegistry;

	/**
	 * Developer commands by name and alias. They're kept apart from the registry, so they never
	 * reach help, the dashboard, or server configuration.
	 */
	public static readonly developerCommands = new Collection<string, Command>();

	/**
	 * Retrieves a command by its canonical name from the cache.
	 *
	 * @param name The canonical name of the command to retrieve.
	 * @returns The command instance if found, otherwise undefined.
	 */
	public static get(name: string): Command | undefined {
		return this.cache.get(name);
	}

	/**
	 * Loads and validates the built-in command collection.
	 */
	public static async load(): Promise<void> {
		const directory = new URL("../../commands/", import.meta.url);

		log.info("Loading commands...");
		const commands = await loadHandlers(directory, Command);

		this.cache.clear();
		this.developerCommands.clear();
		for (const command of commands) {
			if (command.isDeveloper) {
				if (command.registerApplicationCommand || !command.executeMessage)
					throw new Error(
						`Developer command "${command.name}" must be a message command only.`
					);

				for (const name of [command.name, ...command.defaultAliases]) {
					if (this.developerCommands.has(name))
						throw new Error(
							`Developer command name "${name}" is already in use.`
						);

					this.developerCommands.set(name, command);
				}
				continue;
			}

			if (command.registerApplicationCommand && !command.executeInteraction) {
				throw new Error(
					`Command "${command.name}" has registration data but no interaction handler.`
				);
			}
			if (this.cache.has(command.name))
				throw new Error(`Command name "${command.name}" is already in use.`);

			this.cache.set(command.name, command);
		}

		this._validateBuiltInCommands();
		log.info({ count: this.cache.size }, "Successfully loaded commands.");
	}

	/**
	 * Validates the shared built-in command registry after every command has been loaded.
	 *
	 * @throws When registry metadata has drifted or aliases conflict.
	 */
	private static _validateBuiltInCommands(): void {
		const aliases = new Map<string, string>();
		const definitions = new Map(
			BuiltInCommandDefinitions.map(definition => [definition.name, definition.aliases])
		);

		if (definitions.size !== this.cache.size) {
			throw new Error(
				"The built-in command registry does not match the loaded command collection."
			);
		}

		for (const command of this.cache.values()) {
			const expectedAliases = definitions.get(command.name);

			if (
				!expectedAliases ||
				expectedAliases.length !== command.defaultAliases.length ||
				expectedAliases.some(alias => !command.defaultAliases.includes(alias))
			) {
				throw new Error(
					`Built-in command registry entry for "${command.name}" does not match its default aliases.`
				);
			}

			for (const alias of command.defaultAliases) {
				const owner = aliases.get(alias);

				if (this.cache.has(alias)) {
					throw new Error(
						`Default alias "${alias}" for "${command.name}" conflicts with a command name.`
					);
				}

				if (owner !== undefined) {
					throw new Error(
						`Default alias "${alias}" for "${command.name}" is already assigned to "${owner}".`
					);
				}

				aliases.set(alias, command.name);
			}
		}
	}

	/**
	 * Handles an interaction by executing the corresponding command if it exists.
	 *
	 * @param interaction The interaction to handle.
	 * @returns A promise that resolves when the interaction has been handled.
	 */
	public static async handleInteraction(
		interaction: ApplicationCommandInteraction<"guild">
	): Promise<unknown> {
		const config = await ConfigManager.getGuildConfig(interaction.guildId);
		const command = config.resolveApplicationCommand(interaction.commandName);
		const commandName = command?.name ?? interaction.commandName;

		let response: CommandResponse | null;

		if (!command) {
			const error = new Error(`Received an unknown application command.`, {
				cause: `Command "${interaction.commandName}" does not exist in the command manager cache.`
			});

			const sentryId = captureError(error, "Received an unknown application command.", {
				user: {
					id: interaction.user.id,
					username: interaction.user.username
				},
				manager: "commands",
				guildId: interaction.guildId,
				commandName: interaction.commandName,
				interactionId: interaction.id,
				interactionType: interaction.type
			});

			response = this._createFailureResponse(sentryId);
		} else if (!config.isCommandEnabled(command.name)) {
			response = config.render("command.disabled", {
				command_name: command.name,
				...createExecutorMemberVariables(interaction.member)
			});
		} else {
			response = await this._executeInteraction({ command, interaction, config });
		}

		if (response === null) return null;

		if (response.status !== "ready") {
			if (interaction.deferred || interaction.replied)
				await client
					.deleteInteractionReply(interaction.applicationId, interaction.token)
					.catch(() => null);

			return response;
		}

		if (interaction.deferred || interaction.replied) {
			await client.editInteractionReply(interaction, {
				...response.body,
				...CommandManager._getFiles(response)
			});
		} else {
			const flags = config.isEphemeral(commandName)
				? Number(response.body.flags ?? 0) | MessageFlags.Ephemeral
				: response.body.flags;

			await client.createInteractionReply(interaction, {
				...response.body,
				...(flags === undefined ? {} : { flags }),
				...CommandManager._getFiles(response)
			});
		}

		void CommandManager._sendFollowUp(response, config, body =>
			client.createInteractionFollowUp(interaction, {
				...body,
				flags: Number(body.flags ?? 0) | MessageFlags.Ephemeral
			})
		);

		const ttl = config.responseDeleteAfterMs(commandName, response.type);

		if (ttl !== null)
			setTimeout(async () => {
				await client
					.deleteInteractionReply(interaction.applicationId, interaction.token)
					.catch(() => null);
			}, ttl).unref();

		return response;
	}

	/**
	 * Handles a guild message by resolving and executing its command.
	 *
	 * @param message The guild message to handle.
	 * @param providedConfig An already-loaded guild configuration, when available.
	 * @returns The command result, or undefined when the message does not invoke a command.
	 */
	/**
	 * Suggests values while a member types a custom command's option.
	 *
	 * @param interaction The autocomplete interaction.
	 */
	public static async handleAutocomplete(
		interaction: AutocompleteInteraction<"guild">
	): Promise<void> {
		const config = await ConfigManager.getGuildConfig(interaction.guildId);
		const command = config.resolveApplicationCommand(interaction.commandName);
		const focused = interaction.options.getFocusedOption();
		const choices =
			command instanceof CustomCommand
				? command.suggest(config, focused.name, String(focused.value))
				: [];

		await client.respondToAutocomplete(interaction.id, interaction.token, { choices });
	}

	public static async handleMessage(
		message: GuildMessage,
		providedConfig?: GuildConfig
	): Promise<unknown> {
		const channel = message.channel?.isGuildBased() ? message.channel : null;
		if (!channel) return;

		const config = providedConfig ?? (await ConfigManager.getGuildConfig(message.guildId));
		const content = this._resolveMessageCommandContent(message.content, config);

		if (content === null) return;
		if (env.DEVELOPER_IDS.includes(message.author.id)) {
			const response = await this._handleDeveloperMessage(message, content, config);
			if (response !== undefined) return response;
		}

		const trimmed = content.trim();
		const spaceIdx = trimmed.indexOf(" ");

		const commandName = spaceIdx === -1 ? trimmed : trimmed.slice(0, spaceIdx);
		if (!commandName.length) return;

		// Resolve the command before checking the bot's own permissions, which can need a REST
		// request, so messages that only start with a prefix never pay for it.
		const command = config.resolveMessageCommand(commandName);

		if (!command?.executeMessage) return;

		// Nothing is said, because the message may be meant for another bot with the same prefix.
		if (!config.isCommandEnabled(command.name)) return;

		const member = message.member;
		if (!member) return;

		let permissions = client.getChannelPermissions(message.channelId, client.user.id);

		if (!permissions) {
			const clientMember = await client
				.fetchGuildMember(message.guildId, client.user.id)
				.catch(() => null);

			permissions = clientMember ? channel.permissionsFor(clientMember) : null;
		}

		const required = [PermissionFlagsBits.SendMessages, PermissionFlagsBits.EmbedLinks];

		if (!permissions?.has(required)) return;

		const hasCommandPermission = await config.canExecuteApplicationCommand(
			member,
			command.name
		);
		const channelPermission = await config.canExecuteApplicationCommandInChannel(
			member,
			channel,
			command.name
		);
		const parameters = spaceIdx === -1 ? "" : trimmed.substring(spaceIdx + 1).trim();
		const args = command.constructArgumentParser(message, parameters);
		const inputDeleteAfter = config.inputDeleteAfterMs(command.name);

		let inputWillBeDeleted = false;
		let response: CommandResponse | null;

		if (!hasCommandPermission) {
			const variables = {
				command_name: command.name,
				...createExecutorMemberVariables(member)
			};

			// Custom commands may replace the message.
			response =
				command instanceof CustomCommand
					? command.renderMessage(config, "denied", variables)
					: config.render("command.permission_denied", variables);
		} else if (channelPermission !== true) {
			const variables = {
				command_name: command.name,
				channel_id: channel.id,
				channel_name: channel.name,
				channel_mention: channel.toString(),
				...createExecutorMemberVariables(member)
			};

			switch (channelPermission) {
				case NoChannelPermissionError.Server:
					response = config.render("command.server_permission_denied", variables);
					break;

				case NoChannelPermissionError.Channel:
					response = config.render("command.channel_permission_denied", variables);
					break;

				case NoChannelPermissionError.OneCommand:
					response = config.render("command.disabled_in_channel", variables);
					break;

				case NoChannelPermissionError.AllCommands:
					response = config.render("command.all_disabled_in_channel", variables);
					break;
			}
		} else {
			inputWillBeDeleted = inputDeleteAfter !== null;

			response = await this._executeMessage({
				command,
				message,
				args,
				config,
				inputDeleteAfter
			});
		}

		if (response === null) return null;

		const reference = inputWillBeDeleted
			? {}
			: { message_reference: { message_id: message.id, fail_if_not_exists: false } };
		const sendFollowUp = () =>
			void CommandManager._sendFollowUp(response, config, body =>
				client.createChannelMessage(message.channelId, { ...body, ...reference })
			);

		if (response.status !== "ready") {
			sendFollowUp();
			return response;
		}

		const output = await client.createChannelMessage(message.channelId, {
			...response.body,
			...CommandManager._getFiles(response),
			...reference
		});
		sendFollowUp();

		const ttl = config.responseDeleteAfterMs(command.name, response.type);

		if (ttl !== null)
			setTimeout(async () => {
				await client
					.deleteChannelMessage(output.channelId, output.id)
					.catch(() => null); // Ignore deletion failures.
			}, ttl).unref();

		return response;
	}

	/**
	 * Runs a developer command for a developer, skipping the server's command settings.
	 *
	 * @param message The message.
	 * @param content The message's content after the prefix.
	 * @param config The server's configuration.
	 * @returns The command's response, or undefined when the message isn't a developer command.
	 */
	private static async _handleDeveloperMessage(
		message: GuildMessage,
		content: string,
		config: GuildConfig
	): Promise<CommandResponse | null | undefined> {
		const trimmed = content.trim();
		const spaceIdx = trimmed.indexOf(" ");
		const commandName = (
			spaceIdx === -1 ? trimmed : trimmed.slice(0, spaceIdx)
		).toLowerCase();
		const command = this.developerCommands.get(commandName);

		if (!command) return undefined;

		const parameters = spaceIdx === -1 ? "" : trimmed.substring(spaceIdx + 1).trim();
		const response = await this._executeMessage({
			command,
			message,
			args: command.constructArgumentParser(message, parameters),
			config,
			inputDeleteAfter: null
		});

		if (response?.status === "ready")
			await client
				.createChannelMessage(message.channelId, {
					...response.body,
					...CommandManager._getFiles(response),
					message_reference: { message_id: message.id, fail_if_not_exists: false }
				})
				.catch(() => null);

		return response;
	}

	/**
	 * Acknowledges and executes an allowed application command, reporting unexpected failures.
	 */
	private static async _executeInteraction(data: {
		command: Command;
		interaction: ApplicationCommandInteraction<"guild">;
		config: GuildConfig;
	}): Promise<CommandResponse | null> {
		const { command, interaction, config } = data;

		try {
			if (!command.executeInteraction)
				throw new Error(
					`Command "${interaction.commandName}" does not have an interaction execution method.`
				);

			if (command.acknowledgement === "defer")
				await client.deferInteractionReply(
					interaction,
					config.interactionResponseOptions(command.name)
				);

			return await runCommand(command, false, () => command.executeInteraction!(interaction, config));
		} catch (error) {
			const sentryId = captureError(
				error,
				"An error occurred while executing a command.",
				{
					user: {
						id: interaction.user.id,
						username: interaction.user.username
					},
					manager: "commands",
					guildId: interaction.guildId,
					commandName: interaction.commandName,
					interactionId: interaction.id,
					interactionType: interaction.type
				}
			);

			return this._createFailureResponse(sentryId);
		}
	}

	/**
	 * Applies the configured input-deletion timing before executing an allowed message command.
	 * Deletion remains best effort, and command failures retain the same reporting context.
	 */
	private static async _executeMessage(data: {
		command: Command;
		message: GuildMessage;
		args: Args;
		config: GuildConfig;
		inputDeleteAfter: number | null;
	}): Promise<CommandResponse | null> {
		const { command, message, args, config, inputDeleteAfter } = data;

		try {
			if (inputDeleteAfter === 0) {
				await client
					.deleteChannelMessage(message.channelId, message.id)
					.catch(() => null); // Ignore deletion failures.
			} else if (inputDeleteAfter !== null) {
				setTimeout(async () => {
					await client
						.deleteChannelMessage(message.channelId, message.id)
						.catch(() => null);
				}, inputDeleteAfter).unref();
			}

			return await runCommand(command, true, () => command.executeMessage!(message, args, config));
		} catch (error) {
			const sentryId = captureError(
				error,
				"An error occurred while executing a command from a message.",
				{
					user: {
						id: message.author.id,
						username: message.author.username
					},
					manager: "commands",
					guildId: message.guildId,
					commandName: command.name,
					messageId: message.id,
					channelId: message.channelId
				}
			);

			return this._createFailureResponse(sentryId);
		}
	}

	/**
	 * Removes a configured text or bot-mention prefix from message content.
	 *
	 * The longest configured text prefix wins when multiple prefixes overlap. Mention prefixes
	 * must be followed by whitespace or the end of the message.
	 *
	 * @param content The message content to inspect.
	 * @param config The guild configuration controlling message command prefixes.
	 * @returns The content following the matched prefix, or null when no prefix matched.
	 */
	private static _resolveMessageCommandContent(
		content: string,
		config: GuildConfig
	): string | null {
		if (!config.data.commands.disable_mention_prefix && content.startsWith("<@")) {
			const standardMention = `<@${client.user.id}>`;
			const nicknameMention = `<@!${client.user.id}>`;
			let mention: string | null = null;

			if (content.startsWith(standardMention)) mention = standardMention;
			else if (content.startsWith(nicknameMention)) mention = nicknameMention;

			if (mention !== null) {
				const following = content[mention.length];

				if (following === undefined || /\s/u.test(following))
					return content.slice(mention.length).trimStart();
			}
		}

		let matchedPrefix: string | null = null;

		for (const prefix of config.data.commands.prefixes) {
			if (
				content.startsWith(prefix) &&
				(matchedPrefix === null || prefix.length > matchedPrefix.length)
			)
				matchedPrefix = prefix;
		}

		return matchedPrefix === null ? null : content.slice(matchedPrefix.length);
	}

	/**
	 * Sends a response's follow-up once it's ready.
	 *
	 * @param response The response it follows.
	 * @param config The server's configuration.
	 * @param send Sends the follow-up's message.
	 */
	private static async _sendFollowUp(
		response: CommandResponse,
		config: GuildConfig,
		send: (body: ResponseReadyResult["body"]) => Promise<unknown>
	): Promise<void> {
		try {
			const followUp = await response.followUp;

			if (followUp?.status === "ready") await send(followUp.body);
		} catch (error) {
			captureError(error, "Send a command's second response.", { guildId: config.id });
		}
	}

	/**
	 * Gets the upload fields for a response's files.
	 *
	 * @param response The response being delivered.
	 * @returns The files to upload, or no fields when the response has none.
	 */
	private static _getFiles(response: CommandResponse): { files?: RawFile[] } {
		return response.files?.length ? { files: [...response.files] } : {};
	}

	/**
	 * Creates the non-configurable response used for an unexpected command failure.
	 *
	 * @param sentryId The Sentry event ID associated with the failure.
	 * @returns A ready error response containing the Sentry event ID.
	 */
	private static _createFailureResponse(sentryId: string): ResponseRenderResult {
		return {
			status: "ready",
			type: "error",
			body: {
				content: sentryId.startsWith("bot:")
					? `Discord could not complete this action. Server staff can check Error Log in the dashboard for the cause and suggested fix. Reference: \`${sentryId.slice(4)}\`.`
					: `An error occurred while executing this command. Please include this ID when reporting the bug: \`${sentryId}\`.`,
				allowed_mentions: { parse: [] }
			}
		};
	}
}
