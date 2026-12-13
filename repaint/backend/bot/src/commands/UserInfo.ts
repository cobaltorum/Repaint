import {
	RESTPostAPIApplicationCommandsJSONBody,
	ApplicationCommandOptionType,
	ApplicationCommandType,
	ApplicationIntegrationType,
	InteractionContextType,
	PermissionFlagsBits,
	Snowflake
} from "@discordjs/core";
import {
	ResponseRenderResult,
	createExecutorMemberVariables,
	createTargetUserVariables,
	createUserInfoVariables
} from "@repaint/responses";
import { ChatInputCommandInteraction, GuildMessage, Member } from "@repaint/discord-core";
import { client } from "@root/Runtime.js";
import { GuildConfig } from "@config/GuildConfig.js";
import { Args } from "@handlers/Arguments.js";
import { Command } from "@handlers/Commands.js";

/**
 * Renders information about a user in a guild.
 *
 * @param guildId The guild in which member and ban information should be resolved.
 * @param targetId The user whose information should be displayed.
 * @param config The configuration used to render the response.
 * @param viewer Who pressed a button to see it. Someone else's roles, timeout and ban reason are
 * only shown to those who may run this command.
 * @returns The rendered user-information response.
 */
export async function renderUserInfo(
	guildId: Snowflake,
	targetId: Snowflake,
	config: GuildConfig,
	viewer?: Member
): Promise<ResponseRenderResult> {
	if (
		viewer &&
		viewer.id !== targetId &&
		!(await config.canExecuteApplicationCommand(viewer, "userinfo"))
	)
		return config.render("command.permission_denied", {
			command_name: "userinfo",
			...createExecutorMemberVariables(viewer)
		});

	const [member, ban] = await Promise.all([
		client.fetchGuildMember(guildId, targetId).catch(() => null),
		client.fetchGuildBan(guildId, targetId).catch(() => null)
	]);

	const user = member?.user ?? (await client.fetchUser(targetId).catch(() => null));
	if (!user) return config.render("user_info.fetch_failed", { target_id: targetId });

	return config.render("user_info.details", {
		...createTargetUserVariables(user),
		...createUserInfoVariables(member, ban)
	});
}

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
