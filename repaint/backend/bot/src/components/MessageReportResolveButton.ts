import { ResponseRenderResult, createRequesterUserVariables } from "@repaint/responses";
import { ButtonInteraction } from "@repaint/discord-core";
import { MessageFlags } from "@discordjs/core";
import { MessageReportReviewAction } from "@lib/reports/Reports.js";
import { GuildConfig } from "@config/GuildConfig.js";
import { Component } from "@handlers/Components.js";
import { MessageReportManager } from "@lib/reports/MessageReports.js";

export default class MessageReportResolveButton extends Component {
	public constructor() {
		super({ matches: /^message-report-resolve:(\d{17,20})$/ });
	}

	public async execute(
		interaction: ButtonInteraction<"guild">,
		config: GuildConfig
	): Promise<ResponseRenderResult> {
		if (!MessageReportManager.isConfigured(config))
			return config.render(
				"message_report.not_configured",
				createRequesterUserVariables(interaction.user)
			);

		const reportId = interaction.customId.split(":")[1];

		await this.client.deferInteractionReply(interaction, {
			flags: MessageFlags.Ephemeral
		});

		return MessageReportManager.reviewReport({
			reviewer: interaction.member,
			reportId,
			action: MessageReportReviewAction.Resolve,
			config
		});
	}
}
