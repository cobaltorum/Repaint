import { ResponseRenderResult } from "@repaint/responses";
import { ChatInputCommandInteraction, GuildMessage } from "@repaint/discord-core";
import {
	ApplicationCommandType,
	ApplicationIntegrationType,
	InteractionContextType,
	RESTPostAPIApplicationCommandsJSONBody
} from "@discordjs/core";
import { client } from "@root/Runtime.js";
import { GuildConfig } from "@config/GuildConfig.js";
import { Args } from "@handlers/Arguments.js";
import { Command } from "@handlers/Commands.js";

export default class Ping extends Command {
	public constructor() {
		super({
			name: "ping",
			description: "Get the roundtrip latency and websocket heartbeat."
		});
	}

	public registerApplicationCommand(): RESTPostAPIApplicationCommandsJSONBody {
		return {
			name: this.name,
			type: ApplicationCommandType.ChatInput,
			contexts: [InteractionContextType.Guild],
			description: this.description,
			integration_types: [ApplicationIntegrationType.GuildInstall]
		};
	}

	public executeInteraction(
		interaction: ChatInputCommandInteraction<"guild">,
		config: GuildConfig
	): ResponseRenderResult {
		return Ping._execute(interaction.createdTimestamp, config);
	}

	public executeMessage(
		message: GuildMessage,
		_: Args,
		config: GuildConfig
	): ResponseRenderResult {
		return Ping._execute(message.createdTimestamp, config);
	}

	/**
	 * Renders the current gateway and roundtrip latency.
	 *
	 * @param createdTimestamp The timestamp of the command invocation.
	 * @param config The guild configuration used to render the response.
	 * @returns The rendered ping response.
	 */
	private static _execute(createdTimestamp: number, config: GuildConfig): ResponseRenderResult {
		return config.render("ping.done", {
			heartbeat: client.ping,
			roundtrip: String(Math.max(0, Date.now() - createdTimestamp))
		});
	}
}
