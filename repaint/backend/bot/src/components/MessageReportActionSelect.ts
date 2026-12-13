import { ResponseRenderResult, createRequesterUserVariables } from "@repaint/responses";
import { ButtonInteraction, StringSelectMenuInteraction } from "@repaint/discord-core";
import { LabelBuilder, ModalBuilder, TextInputBuilder } from "@discordjs/builders";
import { MessageFlags, TextInputStyle } from "@discordjs/core";
import {
	InfractionAction,
	InfractionAction as InfractionActionValue,
	parseRecordId
} from "@repaint/database";
import {
	MessageReportReviewAction,
	MessageReportReviewAction as MessageReportReviewActionValue,
	MessageReportDeletionTarget
} from "@lib/reports/Reports.js";
import { renderUserInfo } from "@root/commands/UserInfo.js";
import { client } from "@root/Runtime.js";
import { GuildConfig } from "@config/GuildConfig.js";
import { Component } from "@handlers/Components.js";
import { MessageReportManager } from "@lib/reports/MessageReports.js";

/**
 * Infraction actions available from a report.
 */
const PunishmentActions = new Set<InfractionActionValue>([
	InfractionAction.Warn,
	InfractionAction.Mute,
	InfractionAction.Kick,
	InfractionAction.Ban
]);

export default class MessageReportActionSelect extends Component {
	/**
	 * Creates the message-report action-menu handler.
	 */
	public constructor() {
		super({ matches: /^message-report-actions:(\d{1,10})$/ });
	}

	/**
	 * Executes the action selected directly from a report submission.
	 *
	 * @param interaction The report action-menu interaction.
	 * @param config The configuration for the interaction's guild.
	 * @returns The rendered action response, or null after opening a modal.
	 */
	public async execute(
		interaction: StringSelectMenuInteraction<"guild">,
		config: GuildConfig
	): Promise<ResponseRenderResult | null> {
		const reportId = interaction.customId.split(":")[1]!;
		const [kind = "", value = ""] = interaction.values[0]?.split(":") ?? [];
		return executeMessageReportAction(interaction, config, reportId, kind, value);
	}
}

/**
 * Runs one report action from a button or dropdown option: reviewing, deleting a message,
 * showing user info, or opening a punishment form.
 *
 * @param interaction The button or dropdown interaction.
 * @param config The guild's configuration.
 * @param target The report's ID, as the custom ID carried it.
 * @param kind The kind of action, such as "review" or "punish".
 * @param value What the action does, such as "resolve" or "Ban".
 * @returns The response, or null after opening a form.
 */
export async function executeMessageReportAction(
	interaction: ButtonInteraction<"guild"> | StringSelectMenuInteraction<"guild">,
	config: GuildConfig,
	target: string,
	kind: string,
	value: string
): Promise<ResponseRenderResult | null> {
	const reportId = parseRecordId(target);

	if (reportId === null) throw new Error(`Unknown message report "${target}".`);
	if (!MessageReportManager.isConfigured(config))
		return config.render(
			"message_report.not_configured",
			createRequesterUserVariables(interaction.user)
		);

	if (kind === "info" && value) {
		await client.deferInteractionReply(interaction, {
			flags: MessageFlags.Ephemeral
		});

		return renderUserInfo(interaction.guildId, value, config, interaction.member);
	}

	if (
		kind === "review" &&
		Object.values(MessageReportReviewAction).includes(value as MessageReportReviewActionValue)
	) {
		await client.deferInteractionReply(interaction, {
			flags: MessageFlags.Ephemeral
		});

		return MessageReportManager.reviewReport({
			reviewer: interaction.member,
			reportId,
			action: value as MessageReportReviewActionValue,
			config
		});
	}

	if (kind === "delete" && (value === "original" || value === "reference")) {
		await client.deferInteractionReply(interaction, {
			flags: MessageFlags.Ephemeral
		});

		return MessageReportManager.deleteReportedMessage({
			reviewer: interaction.member,
			reportId,
			target: value as MessageReportDeletionTarget,
			config
		});
	}

	if (kind !== "punish" || !PunishmentActions.has(value as InfractionActionValue))
		throw new Error(`Unknown message report action "${kind}:${value}".`);

	const result = await MessageReportManager.getActionContext({
		reviewer: interaction.member,
		reportId,
		config
	});

	if (!result.ok) return result.response;

	const refusal = await MessageReportManager.checkDiscordPermission({
		config,
		reviewer: interaction.member,
		action: value as InfractionActionValue
	});
	if (refusal) return refusal;

	const action = value as InfractionActionValue;
	const reasonInput = new TextInputBuilder()
		.setCustomId("reason")
		.setStyle(TextInputStyle.Paragraph)
		.setRequired(config.requiresReason(action))
		.setMaxLength(1_024)
		.setPlaceholder("Why is this action being taken?");
	const labels = [new LabelBuilder().setLabel("Reason").setTextInputComponent(reasonInput)];

	if (action !== InfractionAction.Kick) {
		const defaultExpiration = config.defaultExpirationFor(action);
		const expirationInput = new TextInputBuilder()
			.setCustomId("expiration")
			.setStyle(TextInputStyle.Short)
			.setRequired(action === InfractionAction.Mute && defaultExpiration === null)
			.setMaxLength(32)
			.setPlaceholder(
				(defaultExpiration
					? `Default: ${defaultExpiration}`
					: action === InfractionAction.Mute
						? "For example: 30m"
						: "Permanent, or for example: 7d"
				).slice(0, 100)
			);

		labels.unshift(
			new LabelBuilder().setLabel("Duration").setTextInputComponent(expirationInput)
		);
	}

	const modal = new ModalBuilder()
		.setCustomId(`message-report-punish:${action}:${reportId}`)
		.setTitle(`${action} Reported User`)
		.addLabelComponents(...labels)
		.toJSON();

	await client.createModal(interaction, modal);
	return null;
}
