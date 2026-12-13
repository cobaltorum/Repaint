import {
	Snowflake,
	ApplicationCommandOptionType,
	ApplicationCommandType,
	ApplicationIntegrationType,
	InteractionContextType,
	PermissionFlagsBits,
	RESTPostAPIApplicationCommandsJSONBody
} from "@discordjs/core";
import { MAX_RECORD_ID } from "@repaint/database";
import {
	ResponseRenderResult,
	createEvidenceListVariables,
	createExecutorMemberVariables,
	createInfractionVariables,
	createTargetMemberVariables
} from "@repaint/responses";
import { ChatInputCommandInteraction, GuildMessage, Member } from "@repaint/discord-core";
import { resolveInfractionUsers, InfractionManager } from "@lib/infractions/Infractions.js";
import { EvidenceManager } from "@lib/infractions/Evidence.js";
import { GuildConfig } from "@config/GuildConfig.js";
import { Args } from "@handlers/Arguments.js";
import { Command } from "@handlers/Commands.js";

export default class InspectInfraction extends Command {
	public constructor() {
		super({
			name: "inspect-infraction",
			category: "Moderation",
			examples: ["123456789012345678"],
			defaultAliases: [
				"infraction",
				"case",
				"inspect-case",
				"view-infraction",
				"infraction-info",
				"ii"
			],
			description: "View a stored infraction."
		});
	}

	public registerApplicationCommand(): RESTPostAPIApplicationCommandsJSONBody {
		return {
			name: this.name,
			type: ApplicationCommandType.ChatInput,
			contexts: [InteractionContextType.Guild],
			integration_types: [ApplicationIntegrationType.GuildInstall],
			default_member_permissions: PermissionFlagsBits.ModerateMembers.toString(),
			description: this.description,
			options: [
				{
					name: "id",
					type: ApplicationCommandOptionType.Integer,
					min_value: 1,
					max_value: MAX_RECORD_ID,
					description: "The infraction ID to inspect.",
					required: true
				}
			]
		};
	}

	public executeInteraction(
		interaction: ChatInputCommandInteraction<"guild">,
		config: GuildConfig
	): Promise<ResponseRenderResult> {
		return InspectInfraction.execute({
			guildId: interaction.guildId,
			id: interaction.options.getInteger("id", true),
			viewer: interaction.member,
			config
		});
	}

	public executeMessage(
		message: GuildMessage,
		args: Args,
		config: GuildConfig
	): Promise<ResponseRenderResult> | ResponseRenderResult {
		const id = args.getId();

		if (!id)
			return config.render(
				"inspect_infraction.id_required",
				createExecutorMemberVariables(message.member!)
			);

		return InspectInfraction.execute({
			guildId: message.guildId,
			id,
			viewer: message.member!,
			config
		});
	}

	/**
	 * Fetches and renders one guild infraction.
	 *
	 * @param data The guild, infraction ID, viewer, and rendering configuration.
	 * @returns The rendered infraction or not-found response.
	 */
	public static async execute(
		data: InspectInfractionExecutionData
	): Promise<ResponseRenderResult> {
		const { guildId, id, viewer, config } = data;

		const infraction = await InfractionManager.getGuildInfraction(guildId, id);

		if (!infraction)
			return config.render("inspect_infraction.not_found", {
				...createExecutorMemberVariables(viewer),
				infraction_id: id
			});

		const [users, evidence] = await Promise.all([
			resolveInfractionUsers(infraction),
			EvidenceManager.list(infraction)
		]);

		return config.render("inspect_infraction.result", {
			...createExecutorMemberVariables(users.executor),
			...createTargetMemberVariables(users.target),
			...createInfractionVariables(infraction),
			...createEvidenceListVariables("infraction_evidence", evidence)
		});
	}
}

/**
 * Data required to inspect an infraction.
 */
interface InspectInfractionExecutionData {
	/**
	 * The guild that must own the infraction.
	 */
	guildId: Snowflake;

	/**
	 * The infraction ID to inspect.
	 */
	id: number;

	/**
	 * The member inspecting the infraction.
	 */
	viewer: Member;

	/**
	 * The guild configuration used to render the response.
	 */
	config: GuildConfig;
}
