import { MessageFlags } from "@discordjs/core";
import { InfractionAction } from "@repaint/database";
import { ResponseRenderResult } from "@repaint/responses";
import { ModalSubmitInteraction } from "@repaint/discord-core";
import {
	CasePunishmentAction,
	punishCaseMember,
	renderDetectionReply
} from "@lib/detection/managers/Dashboard.js";
import { offerToClose } from "@lib/CloseOffer.js";
import { GuildConfig } from "@config/GuildConfig.js";
import { Component } from "@handlers/Components.js";

/**
 * The punishments the form can give.
 */
const PUNISHMENTS: readonly CasePunishmentAction[] = ["Warn", "Mute", "Kick", "Ban"];

export default class DetectionPunishmentModal extends Component {
	/**
	 * Creates the handler of the form that punishes a case's member.
	 */
	public constructor() {
		super({ matches: /^detection-punish:(Warn|Mute|Kick|Ban):(\d{1,10})$/ });
	}

	/**
	 * Punishes a case's member as the moderator, through the same checks as the command, and
	 * records it on the case.
	 *
	 * @param interaction The form's submission.
	 * @param config The configuration for the interaction's guild.
	 * @returns The punishment's own reply, or why it wasn't given, or null once it and the offer to
	 * confirm the case are sent.
	 */
	public async execute(
		interaction: ModalSubmitInteraction<"guild">,
		config: GuildConfig
	): Promise<ResponseRenderResult | null> {
		const [, actionValue = "", caseValue = ""] = interaction.customId.split(":");
		const caseId = Number(caseValue);
		const action = PUNISHMENTS.find(punishment => punishment === actionValue);

		await this.client.deferInteractionReply(interaction, {
			flags: MessageFlags.Ephemeral
		});

		if (!action) throw new Error(`Unknown punishment "${actionValue}".`);

		const reason = interaction.fields.getTextInputValue("reason").trim() || null;
		const expiration =
			action === InfractionAction.Kick
				? null
				: interaction.fields.getTextInputValue("expiration").trim() || null;
		const outcome = await punishCaseMember({
			guildId: interaction.guildId,
			caseId,
			executor: interaction.member,
			action,
			reason,
			expiration,
			config,
			surface: "alert"
		});

		if (outcome.status === "refused") return renderDetectionReply(config, outcome.reply);

		return offerToClose(
			interaction,
			outcome.response,
			config.render("detection.close_offer", { detection_case_id: caseId })
		);
	}
}
