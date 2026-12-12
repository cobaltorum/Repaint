import { ResponseRenderResult, createExecutorMemberVariables } from "@repaint/responses";
import { ChatInputCommandInteraction, GuildMessage } from "@repaint/discord-core";
import {
	ApplicationCommandOptionType,
	ApplicationCommandType,
	ApplicationIntegrationType,
	InteractionContextType,
	PermissionFlagsBits,
	RESTPostAPIApplicationCommandsJSONBody
} from "@discordjs/core";
import { ModerationManager } from "@lib/infractions/Punishments.js";
import { GuildConfig } from "@config/GuildConfig.js";
import { Args } from "@handlers/Arguments.js";
import { Command } from "@handlers/Commands.js";
import { EVIDENCE_FLAG, EVIDENCE_OPTION, EvidenceManager } from "@lib/infractions/Evidence.js";

export default class Unmute extends Command {
	public constructor() {
		super({
			name: "unmute",
			category: "Moderation",
			examples: ["@member Appeal accepted"],
			defaultAliases: ["untimeout", "um", "ut"],
			flags: [EVIDENCE_FLAG],
			description: "Remove a member's active mute."
		});
	}

	public registerApplicationCommand(): RESTPostAPIApplicationCommandsJSONBody {
		return {
			name: this.name,
			type: ApplicationCommandType.ChatInput,
			contexts: [InteractionContextType.Guild],
			integration_types: [ApplicationIntegrationType.GuildInstall],
			description: this.description,
			default_member_permissions: PermissionFlagsBits.ModerateMembers.toString(),
			options: [
				{
					name: "target",
					type: ApplicationCommandOptionType.User,
					description: "The member whose mute should be removed.",
					required: true
				},
				{
					name: "reason",
					type: ApplicationCommandOptionType.String,
					description: "The reason for removing the mute.",
					required: false,
					min_length: 1,
					max_length: 1_024
				},
				EVIDENCE_OPTION
			]
		};
	}

	public async executeInteraction(
		interaction: ChatInputCommandInteraction<"guild">,
		config: GuildConfig
	): Promise<ResponseRenderResult> {
		const target = interaction.options.getMember("target", true);
		const reason = interaction.options.getString("reason");

		const evidence = EvidenceManager.read({
			words: EvidenceManager.words(interaction.options.getString("evidence")),
			attachments: 0,
			executor: interaction.member,
			config
		});
		if (evidence.refusal) return evidence.refusal;

		return ModerationManager.unmute({
			target,
			reason,
			config,
			executor: interaction.member,
			evidence: evidence.items
		});
	}

	public async executeMessage(
		message: GuildMessage,
		args: Args,
		config: GuildConfig
	): Promise<ResponseRenderResult> {
		if (args.finished)
			return config.render(
				"unmute.target_required",
				createExecutorMemberVariables(message.member!)
			);

		const target = await args.getMember();

		if (!target)
			return config.render(
				"unmute.target_not_found",
				createExecutorMemberVariables(message.member!)
			);

		const reason = args.restString();
		const evidence = EvidenceManager.read({
			words: args.getOptions(...EVIDENCE_FLAG.keys),
			attachments: message.attachments.length,
			executor: message.member!,
			config
		});
		if (evidence.refusal) return evidence.refusal;

		return ModerationManager.unmute({
			target,
			reason,
			config,
			executor: message.member!,
			evidence: evidence.items
		});
	}
}
