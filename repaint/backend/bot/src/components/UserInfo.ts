import { Snowflake, MessageFlags } from "@discordjs/core";
import {
	ResponseRenderResult,
	createTargetUserVariables,
	createUserInfoVariables
} from "@repaint/responses";
import { ButtonInteraction } from "@repaint/discord-core";
import { client } from "@root/Runtime.js";
import { GuildConfig } from "@config/GuildConfig.js";
import { Component } from "@handlers/Components.js";

/**
 * Renders information about a user in a guild.
 *
 * @param guildId The guild in which member and ban information should be resolved.
 * @param targetId The user whose information should be displayed.
 * @param config The configuration used to render the response.
 * @returns The rendered user-information response.
 */
export async function renderUserInfo(
	guildId: Snowflake,
	targetId: Snowflake,
	config: GuildConfig
): Promise<ResponseRenderResult> {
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

export default class UserInfo extends Component {
	public constructor() {
		super({ matches: /^user-info:(\d{17,20})$/ });
	}

	public async execute(
		interaction: ButtonInteraction<"guild">,
		config: GuildConfig
	): Promise<ResponseRenderResult> {
		const targetId = interaction.customId.split(":")[1];

		await this.client.deferInteractionReply(interaction, {
			flags: MessageFlags.Ephemeral
		});

		return renderUserInfo(interaction.guildId, targetId, config);
	}
}
