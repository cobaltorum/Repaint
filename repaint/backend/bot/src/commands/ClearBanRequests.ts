import {
	ApplicationCommandType,
	ApplicationIntegrationType,
	InteractionContextType,
	PermissionFlagsBits,
	RESTPostAPIApplicationCommandsJSONBody
} from "@discordjs/core";
import { ResponseRenderResult } from "@repaint/responses";
import { ChatInputCommandInteraction, GuildMessage } from "@repaint/discord-core";
import { client } from "@root/Runtime.js";
import { ClearOpen } from "@lib/ClearOpen.js";
import { GuildConfig } from "@config/GuildConfig.js";
import { Args } from "@handlers/Arguments.js";
import { Command } from "@handlers/Commands.js";

export default class ClearBanRequests extends Command {
	public constructor() {
		super({
			name: "clear-ban-requests",
			category: "Moderation",
			description: "Clear every open ban request at once."
		});
	}

	public registerApplicationCommand(): RESTPostAPIApplicationCommandsJSONBody {
		return {
			name: this.name,
			type: ApplicationCommandType.ChatInput,
			contexts: [InteractionContextType.Guild],
			integration_types: [ApplicationIntegrationType.GuildInstall],
			default_member_permissions: PermissionFlagsBits.ManageGuild.toString(),
			description: this.description
		};
	}

	public executeInteraction(
		interaction: ChatInputCommandInteraction<"guild">,
		config: GuildConfig
	): Promise<ResponseRenderResult | null> {
		return ClearOpen.prompt({
			promptId: interaction.id,
			executor: interaction.member,
			kind: "ban_requests",
			config,
			// The command was deferred, so the prompt replaces that reply.
			send: async body => {
				await client.editInteractionReply(interaction, body);

				return next => client.editInteractionReply(interaction, next);
			}
		});
	}

	public executeMessage(
		message: GuildMessage,
		_: Args,
		config: GuildConfig
	): Promise<ResponseRenderResult | null> {
		return ClearOpen.prompt({
			promptId: message.id,
			executor: message.member!,
			kind: "ban_requests",
			config,
			send: async body => {
				const sent = await client.createChannelMessage(message.channelId, {
					...body,
					message_reference: { message_id: message.id, fail_if_not_exists: false }
				});

				return next => client.editChannelMessage(sent.channelId, sent.id, next);
			}
		});
	}
}
