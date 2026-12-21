import { MessageContextMenuCommandInteraction } from "@repaint/discord-core";
import {
	ApplicationCommandType,
	ApplicationIntegrationType,
	InteractionContextType,
	PermissionFlagsBits,
	RESTPostAPIApplicationCommandsJSONBody
} from "@discordjs/core";
import Evidence from "@root/commands/Evidence.js";
import { menuFiles } from "@lib/infractions/MediaUpload.js";
import { saveMessageEvidence } from "@lib/infractions/MessageEvidence.js";
import { GuildConfig } from "@config/GuildConfig.js";
import { Command, CommandResponse } from "@handlers/Commands.js";

export default class AddEvidence extends Command {
	public constructor() {
		super({
			name: "Add as Evidence",
			category: "Moderation",
			description: "Add a transcript of a message to your latest infraction as evidence."
		});
	}

	public registerApplicationCommand(): RESTPostAPIApplicationCommandsJSONBody {
		return {
			name: this.name,
			type: ApplicationCommandType.Message,
			contexts: [InteractionContextType.Guild],
			integration_types: [ApplicationIntegrationType.GuildInstall],
			default_member_permissions: PermissionFlagsBits.ModerateMembers.toString()
		};
	}

	public async executeInteraction(
		interaction: MessageContextMenuCommandInteraction<"guild">,
		config: GuildConfig
	): Promise<CommandResponse> {
		const message = interaction.options.getTargetMessage();

		return Evidence.add({
			id: null,
			words: [],
			files: menuFiles(message),
			makeItem: () =>
				saveMessageEvidence({
					message,
					messageId: message.id,
					authorId: message.author.id,
					channelId: interaction.channelId!,
					config
				}),
			executor: interaction.member,
			config
		});
	}
}
