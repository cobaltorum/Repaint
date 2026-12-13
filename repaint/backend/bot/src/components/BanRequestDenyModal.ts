import { ResponseRenderResult, createRequesterUserVariables } from "@repaint/responses";
import { ModalSubmitInteraction } from "@repaint/discord-core";
import { MessageFlags } from "@discordjs/core";
import { GuildConfig } from "@config/GuildConfig.js";
import { Component } from "@handlers/Components.js";
import { BanRequestManager, BanRequestReviewAction } from "@lib/BanRequests.js";

export default class BanRequestDenyModal extends Component {
	public constructor() {
		super({ matches: /^ban-request-deny:(\d{1,10})$/ });
	}

	public async execute(
		interaction: ModalSubmitInteraction<"guild">,
		config: GuildConfig
	): Promise<ResponseRenderResult | null> {
		if (!BanRequestManager.isConfigured(config))
			return config.render(
				"ban_request.not_configured",
				createRequesterUserVariables(interaction.user)
			);

		const requestId = Number(interaction.customId.split(":")[1]);

		await this.client.deferInteractionReply(interaction, {
			flags: MessageFlags.Ephemeral
		});

		return BanRequestManager.reviewRequest({
			reviewer: interaction.member,
			action: BanRequestReviewAction.Deny,
			reason: interaction.fields.getTextInputValue("reason"),
			requestId,
			config
		});
	}
}
