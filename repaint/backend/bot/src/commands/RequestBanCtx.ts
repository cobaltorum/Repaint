import { ResponseRenderResult, createRequesterUserVariables } from "@repaint/responses";
import { UserContextMenuCommandInteraction } from "@repaint/discord-core";
import { LabelBuilder, ModalBuilder, TextInputBuilder } from "@discordjs/builders";
import {
	ApplicationCommandType,
	ApplicationIntegrationType,
	InteractionContextType,
	PermissionFlagsBits,
	RESTPostAPIApplicationCommandsJSONBody,
	TextInputStyle
} from "@discordjs/core";
import { BanRequestManager } from "@lib/BanRequests.js";
import { GuildConfig } from "@config/GuildConfig.js";
import { Command } from "@handlers/Commands.js";

export default class RequestBan extends Command {
	public constructor() {
		super({
			name: "Request Ban",
			category: "Moderation",
			acknowledgement: "reply",
			description: "Request a ban for a user."
		});
	}

	public registerApplicationCommand(): RESTPostAPIApplicationCommandsJSONBody {
		return {
			name: this.name,
			type: ApplicationCommandType.User,
			contexts: [InteractionContextType.Guild],
			integration_types: [ApplicationIntegrationType.GuildInstall],
			default_member_permissions: PermissionFlagsBits.ModerateMembers.toString()
		};
	}

	public async executeInteraction(
		interaction: UserContextMenuCommandInteraction<"guild">,
		config: GuildConfig
	): Promise<ResponseRenderResult | null> {
		if (!BanRequestManager.isConfigured(config))
			return config.render(
				"ban_request.not_configured",
				createRequesterUserVariables(interaction.user)
			);

		const target = interaction.options.getTargetUser();
		const durationInput = new TextInputBuilder()
			.setCustomId("duration")
			.setStyle(TextInputStyle.Short)
			.setRequired(false)
			.setMaxLength(32)
			.setPlaceholder("Permanent, or for example: 7d");

		const reasonInput = new TextInputBuilder()
			.setCustomId("reason")
			.setStyle(TextInputStyle.Paragraph)
			.setRequired(config.data.ban_requests.enforce_submission_reason)
			.setMaxLength(1_024);

		const modal = new ModalBuilder()
			.setCustomId(`ban-request-submit:${target.id}`)
			.setTitle(`Ban request: ${target.username}`.slice(0, 45))
			.addLabelComponents(
				new LabelBuilder().setLabel("Duration").setTextInputComponent(durationInput),
				new LabelBuilder().setLabel("Reason").setTextInputComponent(reasonInput)
			)
			.toJSON();

		await this.client.createModal(interaction, modal);
		return null;
	}
}
