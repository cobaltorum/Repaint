import { ResponseRenderResult, createRequesterUserVariables } from "@repaint/responses";
import { ModalSubmitInteraction } from "@repaint/discord-core";
import { MessageFlags } from "@discordjs/core";
import { InfractionAction } from "@repaint/database";
import { ReportPunishment } from "@lib/reports/Reports.js";
import { offerToClose } from "@lib/CloseOffer.js";
import { GuildConfig } from "@config/GuildConfig.js";
import { Component } from "@handlers/Components.js";
import { MessageReportManager } from "@lib/reports/MessageReports.js";

/**
 * The punishments the form can give.
 */
const REPORT_PUNISHMENTS: readonly ReportPunishment[] = ["Warn", "Mute", "Kick", "Ban"];

export default class MessageReportPunishmentModal extends Component {
	public constructor() {
		super({ matches: /^message-report-punish:(Warn|Mute|Kick|Ban):(\d{1,10})$/ });
	}

	public async execute(
		interaction: ModalSubmitInteraction<"guild">,
		config: GuildConfig
	): Promise<ResponseRenderResult | null> {
		if (!MessageReportManager.isConfigured(config))
			return config.render(
				"message_report.not_configured",
				createRequesterUserVariables(interaction.user)
			);

		const [, actionValue = "", reportValue = ""] = interaction.customId.split(":");
		const reportId = Number(reportValue);
		const action = REPORT_PUNISHMENTS.find(punishment => punishment === actionValue);

		await this.client.deferInteractionReply(interaction, {
			flags: MessageFlags.Ephemeral
		});

		if (!action) throw new Error(`Unknown punishment "${actionValue}".`);

		const reason = interaction.fields.getTextInputValue("reason").trim() || null;
		const expiration =
			action === InfractionAction.Kick
				? null
				: interaction.fields.getTextInputValue("expiration").trim() || null;
		const response = await MessageReportManager.punishReportedMember({
			reportId,
			action,
			reviewer: interaction.member,
			reason,
			expiration,
			config,
			surface: "discord"
		});

		return offerToClose(
			interaction,
			response,
			config.render("message_report.close_offer", { message_report_id: reportId })
		);
	}
}
