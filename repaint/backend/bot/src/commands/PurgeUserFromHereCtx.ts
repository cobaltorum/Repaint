import { ResponseRenderResult } from "@repaint/responses";
import { MessageContextMenuCommandInteraction } from "@repaint/discord-core";
import {
	ApplicationCommandType,
	ApplicationIntegrationType,
	InteractionContextType,
	PermissionFlagsBits,
	RESTPostAPIApplicationCommandsJSONBody
} from "@discordjs/core";
import Purge from "@root/commands/Purge.js";
import { GuildConfig } from "@config/GuildConfig.js";
import { Command } from "@handlers/Commands.js";

export default class PurgeUserFromHere extends Command {
	public constructor() {
		super({
			name: "Purge User From Here",
			category: "Moderation",
			description:
				"Delete a message and everything its author sent after it, up to 100 messages."
		});
	}

	public registerApplicationCommand(): RESTPostAPIApplicationCommandsJSONBody {
		return {
			name: this.name,
			type: ApplicationCommandType.Message,
			contexts: [InteractionContextType.Guild],
			integration_types: [ApplicationIntegrationType.GuildInstall],
			default_member_permissions: PermissionFlagsBits.ManageMessages.toString()
		};
	}

	public async executeInteraction(
		interaction: MessageContextMenuCommandInteraction<"guild">,
		config: GuildConfig
	): Promise<ResponseRenderResult> {
		return Purge.promptFrom({
			fromId: interaction.targetId,
			userId: interaction.options.getTargetMessage().author.id,
			beforeId: interaction.id,
			channelId: interaction.channelId!,
			executor: interaction.member,
			config
		});
	}
}
