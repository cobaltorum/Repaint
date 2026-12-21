import { MessageFlags } from "@discordjs/core";
import { ResponseRenderResult, createRequesterUserVariables } from "@repaint/responses";
import { ModalSubmitInteraction } from "@repaint/discord-core";
import Request from "@root/commands/Request.js";
import { BanRequestManager } from "@lib/BanRequests.js";
import { findCommandRefusal } from "@lib/Permissions.js";
import { GuildConfig } from "@config/GuildConfig.js";
import { Component } from "@handlers/Components.js";

export default class BanRequestSubmitModal extends Component {
	public constructor() {
		super({ matches: /^ban-request-submit:(\d{17,20})$/ });
	}

	public async execute(
		interaction: ModalSubmitInteraction<"guild">,
		config: GuildConfig
	): Promise<ResponseRenderResult> {
		if (!BanRequestManager.isConfigured(config))
			return config.render(
				"ban_request.not_configured",
				createRequesterUserVariables(interaction.user)
			);

		await this.client.deferInteractionReply(interaction, { flags: MessageFlags.Ephemeral });

		const refusal = await findCommandRefusal(interaction, config, "Request Ban");
		if (refusal) return refusal;

		return Request.submit({
			target: await this.client.fetchUser(interaction.customId.split(":")[1]!),
			requester: interaction.member,
			duration: interaction.fields.getTextInputValue("duration").trim() || null,
			reason: interaction.fields.getTextInputValue("reason"),
			config
		});
	}
}
