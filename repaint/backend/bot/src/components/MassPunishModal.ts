import { ResponseRenderResult } from "@repaint/responses";
import { ModalSubmitInteraction } from "@repaint/discord-core";
import {
	MASS_FORM_PREFIX,
	MassPunishmentName,
	runMassPunishment
} from "@lib/infractions/MassPunishments.js";
import { findCommandRefusal } from "@lib/Permissions.js";
import { GuildConfig } from "@config/GuildConfig.js";
import { Component } from "@handlers/Components.js";

export default class MassPunishModal extends Component {
	public constructor() {
		super({ matches: /^mass-punish:mass(?:warn|mute|unmute|kick|ban|unban)$/ });
	}

	public async execute(
		interaction: ModalSubmitInteraction<"guild">,
		config: GuildConfig
	): Promise<ResponseRenderResult> {
		const name = interaction.customId.slice(MASS_FORM_PREFIX.length) as MassPunishmentName;

		await this.client.deferInteractionReply(
			interaction,
			config.interactionResponseOptions(name)
		);

		const refusal = await findCommandRefusal(interaction, config, name);
		if (refusal) return refusal;

		return runMassPunishment({
			name,
			list: interaction.fields.getTextInputValue("list"),
			executor: interaction.member,
			channelId: interaction.channelId,
			config
		});
	}
}
