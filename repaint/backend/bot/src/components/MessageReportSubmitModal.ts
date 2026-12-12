import { ResponseRenderResult, createRequesterUserVariables } from "@repaint/responses";
import { ModalSubmitInteraction } from "@repaint/discord-core";
import { MessageFlags } from "@discordjs/core";
import { ReportState } from "@lib/reports/Reports.js";
import { GuildConfig } from "@config/GuildConfig.js";
import { Component } from "@handlers/Components.js";
import { MessageReportManager } from "@lib/reports/MessageReports.js";

export default class MessageReportSubmitModal extends Component {
	public constructor() {
		super({ matches: /^message-report-submit:(\d{17,20})$/ });
	}

	public async execute(
		interaction: ModalSubmitInteraction<"guild">,
		config: GuildConfig
	): Promise<ResponseRenderResult> {
		if (!MessageReportManager.isConfigured(config))
			return config.render(
				"message_report.not_configured",
				createRequesterUserVariables(interaction.user)
			);

		const messageId = interaction.customId.split(":")[1];

		await this.client.deferInteractionReply(interaction, {
			flags: MessageFlags.Ephemeral
		});

		const message = ReportState.takeDraft(
			interaction.guildId,
			interaction.user.id,
			messageId
		);

		if (!message)
			return config.render(
				"message_report.invalid_message",
				createRequesterUserVariables(interaction.user)
			);

		return MessageReportManager.submitReport({
			reporter: interaction.member,
			message,
			reason: interaction.fields.getTextInputValue("reason"),
			config
		});
	}
}
