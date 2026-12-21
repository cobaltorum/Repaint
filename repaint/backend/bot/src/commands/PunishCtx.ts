import { UserContextMenuCommandInteraction } from "@repaint/discord-core";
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

export default class Punish extends Command {
	public constructor() {
		super({
			name: "Punish",
			category: "Moderation",
			acknowledgement: "reply",
			description: "Warn, mute, kick or ban a member."
		});
	}

	public registerApplicationCommand(): RESTPostAPIApplicationCommandsJSONBody {
		return {
			name: this.name,
			type: ApplicationCommandType.User,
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
		interaction: UserContextMenuCommandInteraction<"guild">,
		config: GuildConfig
	): Promise<null> {
		await openPunishForm(interaction, config, interaction.options.getTargetUser(), null);
		return null;
	}
}
