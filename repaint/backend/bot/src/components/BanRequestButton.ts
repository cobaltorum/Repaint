import { parseRecordId } from "@repaint/database";
import {
	ResponseRenderResult,
	createRequesterUserVariables,
	createReviewerMemberVariables
} from "@repaint/responses";
import { ButtonInteraction, StringSelectMenuInteraction } from "@repaint/discord-core";
import { LabelBuilder, ModalBuilder, TextInputBuilder } from "@discordjs/builders";
import { MessageFlags, TextInputStyle } from "@discordjs/core";
import { client } from "@root/Runtime.js";
import { GuildConfig } from "@config/GuildConfig.js";
import { Component } from "@handlers/Components.js";
import {
	BanRequestManager,
	BanRequestReviewAction,
	BanRequestReviewAction as BanRequestReviewActionValue
} from "@lib/BanRequests.js";

export default class BanRequestButton extends Component {
	public constructor() {
		super({ matches: /^ban-request-action:(accept|deny|disregard):(\d{1,10})$/ });
	}

	public async execute(
		interaction: ButtonInteraction<"guild">,
		config: GuildConfig
	): Promise<ResponseRenderResult | null> {
		const [, action, requestId] = interaction.customId.split(":");
		return executeBanRequestAction(
			interaction,
			config,
			requestId!,
			action as BanRequestReviewActionValue
		);
	}
}

/**
 * Reviews a ban request from a button or dropdown option, opening the reason form first when a
 * denial needs one.
 *
 * @param interaction The button or dropdown interaction.
 * @param config The guild's configuration.
 * @param target The ban request's ID, as the custom ID carried it.
 * @param action The review decision.
 * @returns The response, or null after opening the reason form.
 */
export async function executeBanRequestAction(
	interaction: ButtonInteraction<"guild"> | StringSelectMenuInteraction<"guild">,
	config: GuildConfig,
	target: string,
	action: BanRequestReviewActionValue
): Promise<ResponseRenderResult | null> {
	const requestId = parseRecordId(target);

	if (requestId === null) throw new Error(`Unknown ban request "${target}".`);
	if (!BanRequestManager.isConfigured(config))
		return config.render(
			"ban_request.not_configured",
			createRequesterUserVariables(interaction.user)
		);

	// Refuse before the deny reason form, so non-reviewers aren't asked to write one first.
	if (!BanRequestManager.canReview(interaction.member, config))
		return config.render("ban_request.review_permission_denied", {
			...createReviewerMemberVariables(interaction.member),
			ban_request_id: requestId
		});

	if (action === BanRequestReviewAction.Deny && config.data.ban_requests.enforce_deny_reason) {
		const reasonInput = new TextInputBuilder()
			.setCustomId("reason")
			.setStyle(TextInputStyle.Paragraph)
			.setRequired(true)
			.setMaxLength(1_024);

		const reasonLabel = new LabelBuilder()
			.setLabel("Reason")
			.setTextInputComponent(reasonInput);

		const modal = new ModalBuilder()
			.setCustomId(`ban-request-deny:${requestId}`)
			.setTitle("Deny Ban Request")
			.addLabelComponents(reasonLabel)
			.toJSON();

		await client.createModal(interaction, modal);
		return null;
	}

	await client.deferInteractionReply(interaction, {
		flags: MessageFlags.Ephemeral
	});

	return BanRequestManager.reviewRequest({
		reviewer: interaction.member,
		requestId,
		action,
		config,
		reason: null
	});
}
