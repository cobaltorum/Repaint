import { ResponseRenderResult } from "@repaint/responses";
import { UserContextMenuCommandInteraction } from "@repaint/discord-core";
import {
	ApplicationCommandType,
	ApplicationIntegrationType,
	InteractionContextType,
	PermissionFlagsBits,
	RESTPostAPIApplicationCommandsJSONBody
} from "@discordjs/core";
import ListInfractions from "@root/commands/ListInfractions.js";
import { GuildConfig } from "@config/GuildConfig.js";
import { Command } from "@handlers/Commands.js";

export default class ViewInfractions extends Command {
	public constructor() {
		super({
			name: "View Infractions",
			category: "Moderation",
			description: "View a user's infractions."
		});
	}

	public registerApplicationCommand(): RESTPostAPIApplicationCommandsJSONBody {
		return {
			name: this.name,
			type: ApplicationCommandType.User,
			contexts: [InteractionContextType.Guild],
			integration_types: [ApplicationIntegrationType.GuildInstall],
			default_member_permissions: PermissionFlagsBits.ModerateMembers.toString()
		};
	}

	public async executeInteraction(
		interaction: UserContextMenuCommandInteraction<"guild">,
		config: GuildConfig
	): Promise<ResponseRenderResult> {
		return ListInfractions.execute({
			target: interaction.options.getTargetUser(),
			executor: interaction.member,
			action: null,
			source: null,
			moderatorId: null,
			config
		});
	}
}
