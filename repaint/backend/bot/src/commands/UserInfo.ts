import {
	RESTPostAPIApplicationCommandsJSONBody,
	ApplicationCommandOptionType,
	ApplicationCommandType,
	ApplicationIntegrationType,
	InteractionContextType,
	PermissionFlagsBits
} from "@discordjs/core";
import { ResponseRenderResult } from "@repaint/responses";
import { ChatInputCommandInteraction, GuildMessage } from "@repaint/discord-core";
import { renderUserInfo } from "@root/components/UserInfo.js";
import { GuildConfig } from "@config/GuildConfig.js";
import { Args } from "@handlers/Arguments.js";
import { Command } from "@handlers/Commands.js";

export default class UserInfo extends Command {
	public constructor() {
		super({
			name: "userinfo",
			examples: ["", "@member"],
			defaultAliases: ["whois", "ui"],
			description: "Show information about a user."
		});
	}

	public registerApplicationCommand(): RESTPostAPIApplicationCommandsJSONBody {
		return {
			name: this.name,
			description: this.description,
			type: ApplicationCommandType.ChatInput,
			contexts: [InteractionContextType.Guild],
			integration_types: [ApplicationIntegrationType.GuildInstall],
			default_member_permissions: PermissionFlagsBits.ModerateMembers.toString(),
			options: [
				{
					name: "target",
					description: "The user to display. Defaults to you.",
					type: ApplicationCommandOptionType.User
				}
			]
		};
	}

	public executeInteraction(
		interaction: ChatInputCommandInteraction<"guild">,
		config: GuildConfig
	): Promise<ResponseRenderResult> {
		const target = interaction.options.getUser("target") ?? interaction.user;
		return renderUserInfo(interaction.guildId, target.id, config);
	}

	public async executeMessage(
		message: GuildMessage,
		args: Args,
		config: GuildConfig
	): Promise<ResponseRenderResult> {
		const target = args.finished ? message.author : await args.getUser();
		if (!target) return config.render("user_info.target_not_found", {});

		return renderUserInfo(message.guildId, target.id, config);
	}
}
