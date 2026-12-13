import {
	ResponseRenderResult,
	createRequesterUserVariables,
	withControlRows
} from "@repaint/responses";
import { ModalSubmitInteraction } from "@repaint/discord-core";
import { ButtonStyle, ComponentType, MessageFlags } from "@discordjs/core";
import { InfractionAction } from "@repaint/database";
import { ReportPunishment } from "@lib/reports/Reports.js";
import { GuildConfig } from "@config/GuildConfig.js";
import { Component } from "@handlers/Components.js";
import { MessageReportManager } from "@lib/reports/MessageReports.js";

/**
 * The punishments the form can give.
 */
const REPORT_PUNISHMENTS: readonly ReportPunishment[] = ["Warn", "Mute", "Kick", "Ban"];

export default class MessageReportPunishmentModal extends Component {
	public constructor() {
		super({ matches: /^message-report-punish:(Warn|Mute|Kick|Ban):(\d{17,20})$/ });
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

		const [, actionValue = "", reportId = ""] = interaction.customId.split(":");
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

		return addResolvePrompt(response, reportId);
	}
}

/**
 * Adds a built-in resolution prompt after a successful punishment.
 *
 * @param response The rendered punishment response.
 * @param reportId The pending report to resolve.
 * @returns The response with the resolution prompt attached.
 */
function addResolvePrompt(response: ResponseRenderResult, reportId: string): ResponseRenderResult {
	if (response.type === "error" || response.status === "invalid") return response;

	return {
		status: "ready",
		type: "normal",
		// Appended, since replacing the components would erase a card response.
		body: withControlRows(response.status === "ready" ? response.body : {}, [
			{
				type: ComponentType.ActionRow,
				components: [
					{
						type: ComponentType.Button,
						style: ButtonStyle.Success,
						custom_id: `message-report-resolve:${reportId}`,
						label: "Resolve Report"
					}
				]
			}
		])
	};
}
