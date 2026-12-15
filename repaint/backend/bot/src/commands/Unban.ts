import { createExecutorMemberVariables } from "@repaint/responses";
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
import { Command, CommandResponse } from "@handlers/Commands.js";
import { EVIDENCE_FLAG, EVIDENCE_OPTION, EvidenceManager } from "@lib/infractions/Evidence.js";
import {
	FILES_FLAGS,
	FILE_OPTION,
	messageFiles,
	optionFiles
} from "@lib/infractions/MediaUpload.js";

export default class Unban extends Command {
	public constructor() {
		super({
			name: "unban",
			category: "Moderation",
			examples: ["123456789012345678 Appeal accepted"],
			description: "Remove a user's server ban.",
			defaultAliases: ["ub", "unbanish"],
			flags: [EVIDENCE_FLAG, ...FILES_FLAGS]
		});
	}

	public registerApplicationCommand(): RESTPostAPIApplicationCommandsJSONBody {
		return {
			name: this.name,
			type: ApplicationCommandType.ChatInput,
			contexts: [InteractionContextType.Guild],
			integration_types: [ApplicationIntegrationType.GuildInstall],
			description: this.description,
			default_member_permissions: PermissionFlagsBits.BanMembers.toString(),
			options: [
				{
					name: "target",
					type: ApplicationCommandOptionType.User,
					description: "The user to unban.",
					required: true
				},
				{
					name: "reason",
					type: ApplicationCommandOptionType.String,
					description: "The reason for the unban.",
					required: false,
					min_length: 1,
					max_length: 1_024
				},
				EVIDENCE_OPTION,
				FILE_OPTION
			]
		};
	}

	public async executeInteraction(
		interaction: ChatInputCommandInteraction<"guild">,
		config: GuildConfig
	): Promise<CommandResponse> {
		const target = interaction.options.getUser("target", true);

		if (!target)
			return config.render(
				"unban.target_not_found",
				createExecutorMemberVariables(interaction.member)
			);

		const reason = interaction.options.getString("reason");
		const evidence = EvidenceManager.read({
			words: EvidenceManager.words(interaction.options.getString("evidence")),
			files: optionFiles(interaction.options.getAttachment("file")),
			executor: interaction.member,
			config
		});
		if (evidence.refusal) return evidence.refusal;

		return ModerationManager.unban({
			target,
			reason,
			config,
			executor: interaction.member,
			evidence: evidence.items,
			media: evidence.media
		});
	}

	public async executeMessage(
		message: GuildMessage,
		args: Args,
		config: GuildConfig
	): Promise<CommandResponse> {
		if (args.finished)
			return config.render(
				"unban.target_required",
				createExecutorMemberVariables(message.member!)
			);

		const target = await args.getUser();

		if (!target)
			return config.render(
				"unban.target_not_found",
				createExecutorMemberVariables(message.member!)
			);

		const reason = args.restString();
		const evidence = EvidenceManager.read({
			words: args.getOptions(...EVIDENCE_FLAG.keys),
			files: messageFiles(message, args, { isAutomatic: false }),
			executor: message.member!,
			config
		});
		if (evidence.refusal) return evidence.refusal;

		return ModerationManager.unban({
			target,
			reason,
			config,
			executor: message.member!,
			evidence: evidence.items,
			media: evidence.media
		});
	}
}
