import { MessageContextMenuCommandInteraction } from "@repaint/discord-core";
import {
	ApplicationCommandType,
	ApplicationIntegrationType,
	InteractionContextType,
	PermissionFlagsBits,
	RESTPostAPIApplicationCommandsJSONBody
} from "@discordjs/core";
import { openPunishForm } from "@lib/PunishForm.js";
import { GuildConfig } from "@config/GuildConfig.js";
import { Command } from "@handlers/Commands.js";

export default class PunishAuthor extends Command {
	public constructor() {
		super({
			name: "Punish Author",
			category: "Moderation",
			acknowledgement: "reply",
			description:
				"Warn, mute, kick or ban a message's author, with a transcript as evidence."
		});
	}

	public registerApplicationCommand(): RESTPostAPIApplicationCommandsJSONBody {
		return {
			name: this.name,
			type: ApplicationCommandType.Message,
			contexts: [InteractionContextType.Guild],
			integration_types: [ApplicationIntegrationType.GuildInstall],
			// Discord asks for all of them, since the form can give any of these punishments.
			default_member_permissions: (
				PermissionFlagsBits.ModerateMembers |
				PermissionFlagsBits.KickMembers |
				PermissionFlagsBits.BanMembers
			).toString()
		};
	}

	public async executeInteraction(
		interaction: MessageContextMenuCommandInteraction<"guild">,
		config: GuildConfig
	): Promise<null> {
		const message = interaction.options.getTargetMessage();

		await openPunishForm(interaction, config, message.author, message.id);
		return null;
	}
}
