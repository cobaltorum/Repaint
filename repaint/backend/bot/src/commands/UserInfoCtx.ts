import { ResponseRenderResult } from "@repaint/responses";
import { UserContextMenuCommandInteraction } from "@repaint/discord-core";
import {
	ApplicationCommandType,
	ApplicationIntegrationType,
	InteractionContextType,
	PermissionFlagsBits,
	RESTPostAPIApplicationCommandsJSONBody
} from "@discordjs/core";
import { renderUserInfo } from "@root/commands/UserInfo.js";
import { GuildConfig } from "@config/GuildConfig.js";
import { Command } from "@handlers/Commands.js";

export default class UserInfoMenu extends Command {
	public constructor() {
		super({
			name: "User Info",
			category: "Moderation",
			description: "Show information about a user."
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
		return renderUserInfo(interaction.guildId, interaction.targetId, config);
	}
}
