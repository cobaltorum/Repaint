import { ResponseRenderResult, createRequesterUserVariables } from "@repaint/responses";
import { MessageContextMenuCommandInteraction } from "@repaint/discord-core";
import { LabelBuilder, ModalBuilder, TextInputBuilder } from "@discordjs/builders";
import {
	ApplicationCommandType,
	ApplicationIntegrationType,
	InteractionContextType,
	MessageFlags,
	TextInputStyle,
	RESTPostAPIApplicationCommandsJSONBody
} from "@discordjs/core";
import { ReportState } from "@lib/reports/Reports.js";
import { GuildConfig } from "@config/GuildConfig.js";
import { Command } from "@handlers/Commands.js";
import { MessageReportManager } from "@lib/reports/MessageReports.js";

export default class ReportMessage extends Command {
	public constructor() {
		super({
			name: "Report Message",
			category: "Moderation",
			description: "Report a message to the server moderators.",
			acknowledgement: "reply"
		});
	}

	public registerApplicationCommand(): RESTPostAPIApplicationCommandsJSONBody {
		return {
			name: this.name,
			type: ApplicationCommandType.Message,
			contexts: [InteractionContextType.Guild],
			integration_types: [ApplicationIntegrationType.GuildInstall]
		};
	}

	public async executeInteraction(
		interaction: MessageContextMenuCommandInteraction<"guild">,
		config: GuildConfig
	): Promise<ResponseRenderResult | null> {
		if (!MessageReportManager.isConfigured(config))
			return config.render(
				"message_report.not_configured",
				createRequesterUserVariables(interaction.user)
			);

		const message = interaction.targetMessage;

		if (!message)
			return config.render(
				"message_report.invalid_message",
				createRequesterUserVariables(interaction.user)
			);

		if (config.data.message_reports.enforce_report_reason) {
			const blocked = await MessageReportManager.validateSubmission({
				reporter: interaction.member,
				message,
				config
			});

			if (blocked) return blocked;

			ReportState.createDraft(interaction.member, message);
			const modalConfig = config.data.message_reports.reason_modal;

			const reasonInput = new TextInputBuilder()
				.setCustomId("reason")
				.setStyle(TextInputStyle.Paragraph)
				.setRequired(true)
				.setMinLength(1)
				.setMaxLength(1_024);

			if (modalConfig.placeholder) reasonInput.setPlaceholder(modalConfig.placeholder);

			const reasonLabel = new LabelBuilder()
				.setLabel(modalConfig.label)
				.setTextInputComponent(reasonInput);
			const modal = new ModalBuilder()
				.setCustomId(`message-report-submit:${message.id}`)
				.setTitle(modalConfig.title)
				.addLabelComponents(reasonLabel)
				.toJSON();

			await this.client.createModal(interaction, modal);
			return null;
		}

		await this.client.deferInteractionReply(interaction, {
			flags: MessageFlags.Ephemeral
		});

		return MessageReportManager.submitReport({
			reporter: interaction.member,
			message,
			reason: config.data.message_reports.default_reason,
			config
		});
	}
}
