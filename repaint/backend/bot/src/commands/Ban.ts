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
import { PURGE_FLAG, PURGE_OPTION, PunishmentPurge } from "@lib/infractions/PunishmentPurge.js";

export default class Ban extends Command {
	public constructor() {
		super({
			name: "ban",
			category: "Moderation",
			examples: [
				"@member 7d Repeated harassment",
				"123456789012345678 Raiding other servers"
			],
			description: "Ban a user from the server, even before they join.",
			defaultAliases: ["b", "banish"],
			flags: [EVIDENCE_FLAG, PURGE_FLAG, ...FILES_FLAGS]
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
					description: "The user to ban. They don't need to be in the server.",
					required: true
				},
				{
					name: "expiration",
					type: ApplicationCommandOptionType.String,
					description: "The ban duration, or a permanent expiration.",
					required: false
				},
				{
					name: "reason",
					type: ApplicationCommandOptionType.String,
					description: "The reason for the ban.",
					required: false,
					min_length: 1,
					max_length: 1_024
				},
				EVIDENCE_OPTION,
				FILE_OPTION,
				PURGE_OPTION
			]
		};
	}

	public async executeInteraction(
		interaction: ChatInputCommandInteraction<"guild">,
		config: GuildConfig
	): Promise<CommandResponse> {
		const target =
			interaction.options.getMember("target") ??
			interaction.options.getUser("target", true);
		const expiration = interaction.options.getString("expiration");
		const reason = interaction.options.getString("reason");

		const evidence = EvidenceManager.read({
			words: EvidenceManager.words(interaction.options.getString("evidence")),
			files: optionFiles(interaction.options.getAttachment("file")),
			executor: interaction.member,
			config
		});
		if (evidence.refusal) return evidence.refusal;

		const purge = await PunishmentPurge.prepare({
			count: interaction.options.getInteger("purge"),
			channelId: interaction.channelId!,
			targetId: target.id,
			repliedId: null,
			executor: interaction.member,
			config
		});
		if (purge.refusal) return purge.refusal;

		return ModerationManager.ban({
			target,
			reason,
			config,
			executor: interaction.member,
			expiration,
			evidence: evidence.items,
			media: evidence.media,
			purge: purge.run
		});
	}

	public async executeMessage(
		message: GuildMessage,
		args: Args,
		config: GuildConfig
	): Promise<CommandResponse> {
		const replied = PunishmentPurge.replied(message);

		if (args.finished && !replied)
			return config.render(
				"ban.target_required",
				createExecutorMemberVariables(message.member!)
			);

		const target = await args.getMemberOrUser(replied?.author.id);

		if (!target)
			return config.render(
				"ban.target_not_found",
				createExecutorMemberVariables(message.member!)
			);

		const expiration = args.getDuration();
		const reason = args.restString();

		const evidence = EvidenceManager.read({
			words: args.getOptions(...EVIDENCE_FLAG.keys),
			files: messageFiles(message, args, {
				isAutomatic: replied?.author.id === target.id
			}),
			executor: message.member!,
			config
		});
		if (evidence.refusal) return evidence.refusal;

		const purge = await PunishmentPurge.prepare({
			count: args.getOption(...PURGE_FLAG.keys),
			channelId: message.channelId,
			targetId: target.id,
			repliedId: replied?.author.id === target.id ? replied.id : null,
			executor: message.member!,
			config
		});
		if (purge.refusal) return purge.refusal;

		return ModerationManager.ban({
			target,
			reason,
			config,
			executor: message.member!,
			expiration,
			evidence: evidence.items,
			media: evidence.media,
			purge: purge.run
		});
	}
}
