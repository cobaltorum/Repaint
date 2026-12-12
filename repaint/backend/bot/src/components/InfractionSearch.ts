import { MessageFlags } from "@discordjs/core";
import { createExecutorMemberVariables, ResponseRenderResult } from "@repaint/responses";
import { ButtonInteraction } from "@repaint/discord-core";
import { renderInfractionList } from "@lib/infractions/Management.js";
import { GuildConfig } from "@config/GuildConfig.js";
import { Component } from "@handlers/Components.js";

export default class InfractionSearch extends Component {
	public constructor() {
		super({ matches: /^infraction-search:(\d{17,20})$/ });
	}

	public async execute(
		interaction: ButtonInteraction<"guild">,
		config: GuildConfig
	): Promise<ResponseRenderResult> {
		await this.client.deferInteractionReply(interaction, {
			flags: MessageFlags.Ephemeral
		});

		const commandName = "list-infractions";
		const variables = {
			command_name: commandName,
			...createExecutorMemberVariables(interaction.member)
		};

		if (!config.isCommandEnabled(commandName))
			return config.render("command.disabled", variables);

		if (!(await config.canExecuteApplicationCommand(interaction.member, commandName))) {
			return config.render("command.permission_denied", variables);
		}

		if (!interaction.channelId) return config.render("command.permission_denied", variables);

		const channel = await this.client.fetchChannel(interaction.channelId);

		if (
			!channel.isGuildBased() ||
			(await config.canExecuteApplicationCommandInChannel(
				interaction.member,
				channel,
				commandName
			)) !== true
		) {
			return config.render("command.permission_denied", variables);
		}

		const targetId = interaction.customId.split(":")[1];
		const target = await this.client.fetchUser(targetId).catch(() => null);

		if (!target)
			return config.render(
				"list_infractions.target_not_found",
				createExecutorMemberVariables(interaction.member)
			);

		return renderInfractionList({
			guildId: interaction.guildId,
			target,
			controller: interaction.member,
			action: null,
			source: null,
			moderatorId: null,
			page: 1,
			config
		});
	}
}
