import { InfractionAction as InfractionActionValue, InfractionAction } from "@repaint/database";
import { ResponseRenderResult, createExecutorMemberVariables } from "@repaint/responses";
import { ChatInputCommandInteraction, GuildMessage, Member, User } from "@repaint/discord-core";
import {
	ApplicationCommandOptionType,
	ApplicationCommandType,
	ApplicationIntegrationType,
	InteractionContextType,
	RESTPostAPIApplicationCommandsJSONBody,
	Snowflake
} from "@discordjs/core";
import {
	resolveInfractionAction,
	resolveInfractionSource,
	InfractionSource,
	InfractionSource as InfractionSourceValue
} from "@lib/infractions/Infractions.js";
import { renderInfractionList } from "@lib/infractions/Management.js";
import { GuildConfig } from "@config/GuildConfig.js";
import { Args } from "@handlers/Arguments.js";
import { Command } from "@handlers/Commands.js";

export default class ListInfractions extends Command {
	public constructor() {
		super({
			name: "list-infractions",
			category: "Moderation",
			examples: ["", "@member --action Warn --source Manual"],
			defaultAliases: [
				"list-warnings",
				"infractions",
				"warnings",
				"warns",
				"cases",
				"case-history"
			],
			description: "View your infractions or search another user's history.",
			flags: [
				{ keys: ["action", "a"], parseValue: true },
				{ keys: ["source", "s"], parseValue: true },
				{ keys: ["moderator", "mod", "m"], parseValue: true }
			]
		});
	}

	public registerApplicationCommand(): RESTPostAPIApplicationCommandsJSONBody {
		return {
			name: this.name,
			type: ApplicationCommandType.ChatInput,
			contexts: [InteractionContextType.Guild],
			integration_types: [ApplicationIntegrationType.GuildInstall],
			description: this.description,
			options: [
				{
					name: "user",
					type: ApplicationCommandOptionType.User,
					description: "The user whose infractions should be listed.",
					required: false
				},
				{
					name: "action",
					type: ApplicationCommandOptionType.String,
					description: "Only include one infraction action.",
					required: false,
					choices: Object.values(InfractionAction).map(action => ({
						name: action,
						value: action
					}))
				},
				{
					name: "source",
					type: ApplicationCommandOptionType.String,
					description: "Only include infractions from one source.",
					required: false,
					choices: Object.values(InfractionSource).map(source => ({
						name: source,
						value: source
					}))
				},
				{
					name: "moderator",
					type: ApplicationCommandOptionType.User,
					description: "Only include infractions issued by one moderator.",
					required: false
				}
			]
		};
	}

	public async executeInteraction(
		interaction: ChatInputCommandInteraction<"guild">,
		config: GuildConfig
	): Promise<ResponseRenderResult> {
		return ListInfractions.execute({
			target: interaction.options.getUser("user") ?? interaction.user,
			executor: interaction.member,
			action: interaction.options.getString("action") as InfractionActionValue | null,
			source: interaction.options.getString("source") as InfractionSourceValue | null,
			moderatorId: interaction.options.getUser("moderator")?.id ?? null,
			config
		});
	}

	public async executeMessage(
		message: GuildMessage,
		args: Args,
		config: GuildConfig
	): Promise<ResponseRenderResult> {
		const executor = message.member!;
		const hasTarget = !args.finished;
		const target = hasTarget ? await args.getUser() : message.author;

		if (!target)
			return config.render(
				"list_infractions.target_not_found",
				createExecutorMemberVariables(executor)
			);

		const rawAction = args.getOption("action", "a");
		const action = rawAction ? resolveInfractionAction(rawAction) : null;

		if (rawAction && !action)
			return config.render("list_infractions.invalid_action", {
				...createExecutorMemberVariables(executor),
				infraction_list_invalid_filter: rawAction
			});

		const rawSource = args.getOption("source", "s");
		const source = rawSource ? resolveInfractionSource(rawSource) : null;

		if (rawSource && !source)
			return config.render("list_infractions.invalid_source", {
				...createExecutorMemberVariables(executor),
				infraction_list_invalid_filter: rawSource
			});

		const rawModerator = args.getOption("moderator", "mod", "m");
		const moderatorId = rawModerator ? Args.parseUserId(rawModerator) : null;

		if (rawModerator && !moderatorId)
			return config.render(
				"list_infractions.moderator_not_found",
				createExecutorMemberVariables(executor)
			);

		return ListInfractions.execute({
			target,
			executor,
			action,
			source,
			moderatorId,
			config
		});
	}

	/**
	 * Validates list access and renders the first matching infraction page.
	 *
	 * @param data The target, executor, filters, and guild configuration.
	 * @returns The rendered first page or permission failure.
	 */
	public static async execute(
		data: ListInfractionsExecutionData
	): Promise<ResponseRenderResult> {
		const { target, executor, action, source, moderatorId, config } = data;

		return renderInfractionList({
			guildId: executor.guildId,
			target,
			controller: executor,
			action,
			source,
			moderatorId,
			page: 1,
			config
		});
	}
}

/**
 * Data required to list a user's infractions.
 */
interface ListInfractionsExecutionData {
	/**
	 * The user whose infractions should be listed.
	 */
	target: User;

	/**
	 * The member who invoked the command.
	 */
	executor: Member;

	/**
	 * The optional action filter.
	 */
	action: InfractionActionValue | null;

	/**
	 * The optional source filter.
	 */
	source: InfractionSourceValue | null;

	/**
	 * The moderator whose issued infractions should be included.
	 */
	moderatorId: Snowflake | null;

	/**
	 * The guild configuration controlling command access and rendering.
	 */
	config: GuildConfig;
}
