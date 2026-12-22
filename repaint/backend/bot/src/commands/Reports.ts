import {
	MAX_REPORT_BLOCK_MS,
	MIN_REPORT_BLOCK_MS,
	RawGuildConfig,
	findReportBlock,
	setReportBlock
} from "@repaint/config";
import { parseDuration } from "@repaint/utils";
import {
	ResponseRenderResult,
	createRequesterUserVariables,
	createReviewerMemberVariables,
	createTargetUserVariables
} from "@repaint/responses";
import { ChatInputCommandInteraction, GuildMessage, Member, User } from "@repaint/discord-core";
import {
	ApplicationCommandOptionType,
	ApplicationCommandType,
	ApplicationIntegrationType,
	InteractionContextType,
	MessageFlags,
	PermissionFlagsBits,
	RESTPostAPIApplicationCommandsJSONBody
} from "@discordjs/core";
import {
	MessageReportLeaderboard,
	MessageReportLeaderboard as MessageReportLeaderboardValue,
	searchReports,
	renderLeaderboard
} from "@lib/reports/Reports.js";
import { GuildConfig } from "@config/GuildConfig.js";
import { ConfigManager } from "@config/ConfigManager.js";
import { Args } from "@handlers/Arguments.js";
import { Command } from "@handlers/Commands.js";
import { MessageReportManager } from "@lib/reports/MessageReports.js";

export default class Reports extends Command {
	public constructor() {
		super({
			name: "reports",
			category: "Moderation",
			examples: [
				"search",
				"search @member",
				"blacklist @member 7d",
				"leaderboard accuracy"
			],
			description: "Manage the message report system.",
			acknowledgement: "reply"
		});
	}

	public registerApplicationCommand(): RESTPostAPIApplicationCommandsJSONBody {
		return {
			name: this.name,
			description: this.description,
			type: ApplicationCommandType.ChatInput,
			contexts: [InteractionContextType.Guild],
			integration_types: [ApplicationIntegrationType.GuildInstall],
			default_member_permissions: PermissionFlagsBits.ManageMessages.toString(),
			options: [
				{
					name: "blacklist",
					description: "Prevent a user from submitting message reports.",
					type: ApplicationCommandOptionType.Subcommand,
					options: [
						{
							name: "user",
							description: "The user to blacklist.",
							type: ApplicationCommandOptionType.User,
							required: true
						},
						{
							name: "duration",
							description:
								"How long, between 1 minute and 1 year. Leave empty to block until unblacklisted.",
							type: ApplicationCommandOptionType.String,
							required: false
						}
					]
				},
				{
					name: "unblacklist",
					description: "Allow a user to submit message reports again.",
					type: ApplicationCommandOptionType.Subcommand,
					options: [
						{
							name: "user",
							description: "The user to unblacklist.",
							type: ApplicationCommandOptionType.User,
							required: true
						}
					]
				},
				{
					name: "search",
					description: "Search pending message reports.",
					type: ApplicationCommandOptionType.Subcommand,
					options: [
						{
							name: "user",
							description: "Only show messages authored by this user.",
							type: ApplicationCommandOptionType.User,
							required: false
						}
					]
				},
				{
					name: "leaderboard",
					description: "View report-system leaderboards.",
					type: ApplicationCommandOptionType.Subcommand,
					options: [
						{
							name: "query",
							description: "The leaderboard to display.",
							type: ApplicationCommandOptionType.String,
							required: true,
							choices: [
								{
									name: "Most Accurate Reporters",
									value: MessageReportLeaderboard.Accuracy
								},
								{
									name: "Most Active Reporters",
									value: MessageReportLeaderboard.Activity
								},
								{
									name: "Most Reported Users",
									value: MessageReportLeaderboard.Reported
								}
							]
						}
					]
				}
			]
		};
	}

	public async executeInteraction(
		interaction: ChatInputCommandInteraction<"guild">,
		config: GuildConfig
	): Promise<ResponseRenderResult> {
		await this.client.deferInteractionReply(interaction, {
			flags: MessageFlags.Ephemeral
		});

		const subcommand = interaction.options.getSubcommand(true);

		return Reports._execute(interaction.member, config, subcommand, {
			target: interaction.options.getUser("user"),
			duration: interaction.options.getString("duration"),
			query: interaction.options.getString("query")
		});
	}

	public async executeMessage(
		message: GuildMessage,
		args: Args,
		config: GuildConfig
	): Promise<ResponseRenderResult | null> {
		const subcommand = args.getString()?.toLowerCase();

		if (!["blacklist", "unblacklist", "search", "leaderboard"].includes(subcommand!))
			return null; // Unknown subcommands are ignored.

		// Searching takes an optional user; a user that can't be found is still an error.
		const given = subcommand !== "leaderboard" && !args.finished;
		const target = given ? await args.getUser() : null;

		if (given && !target)
			return config.render(
				"message_report.target_not_found",
				createReviewerMemberVariables(message.member!)
			);

		return Reports._execute(message.member!, config, subcommand!, {
			target,
			duration: subcommand === "blacklist" ? args.getString() : null,
			query:
				subcommand === "leaderboard" ? (args.getString()?.toLowerCase() ?? null) : null
		});
	}

	/**
	 * Checks that the member may manage reports, then runs the subcommand.
	 *
	 * @param member The member managing reports.
	 * @param config The current guild configuration.
	 * @param subcommand The selected subcommand.
	 * @param input The user, duration, and leaderboard given, null for each one that wasn't.
	 * @returns The rendered response.
	 */
	private static async _execute(
		member: Member,
		config: GuildConfig,
		subcommand: string,
		input: { target: User | null; duration: string | null; query: string | null }
	): Promise<ResponseRenderResult> {
		if (!MessageReportManager.isConfigured(config))
			return config.render(
				"message_report.not_configured",
				createRequesterUserVariables(member.user)
			);

		const reviewerVariables = createReviewerMemberVariables(member);

		if (!MessageReportManager.canReview(member, config))
			return config.render(
				"message_report.management_permission_denied",
				reviewerVariables
			);

		switch (subcommand) {
			case "blacklist":
			case "unblacklist":
				if (!input.target)
					return config.render("message_report.target_not_found", reviewerVariables);

				return Reports._setBlacklist(
					member,
					config,
					subcommand === "blacklist",
					input.target,
					subcommand === "blacklist" ? input.duration : null
				);

			case "search":
				return searchReports({
					config,
					reviewer: member,
					targetId: input.target?.id ?? null,
					page: 1
				});

			case "leaderboard":
				if (
					!Object.values(MessageReportLeaderboard).includes(
						input.query as MessageReportLeaderboardValue
					)
				)
					return config.render(
						"message_report.invalid_leaderboard",
						reviewerVariables
					);

				return renderLeaderboard({
					config,
					reviewer: member,
					query: input.query as MessageReportLeaderboardValue
				});

			default:
				throw new Error(`Unknown reports subcommand "${subcommand}".`);
		}
	}

	/**
	 * Updates the configured report blacklist.
	 *
	 * @param reviewer The member managing reports.
	 * @param config The current guild configuration.
	 * @param blacklisted Whether the target should be added or removed.
	 * @param target The user to blacklist or unblacklist.
	 * @param given The blacklist's duration, or null when none was given.
	 * @returns The rendered blacklist update response.
	 */
	private static async _setBlacklist(
		reviewer: Member,
		config: GuildConfig,
		blacklisted: boolean,
		target: User,
		given: string | null
	): Promise<ResponseRenderResult> {
		const variables = {
			...createReviewerMemberVariables(reviewer),
			...createTargetUserVariables(target)
		};

		if (blacklisted && target.id === reviewer.id)
			return config.render("message_report.blacklist_self", variables);

		const duration = given === null ? null : parseDuration(given);

		if (
			given !== null &&
			(duration === null ||
				duration < MIN_REPORT_BLOCK_MS ||
				duration > MAX_REPORT_BLOCK_MS)
		)
			return config.render("message_report.invalid_blacklist_duration", variables);

		const now = Date.now();
		const current = findReportBlock(
			config.data.message_reports.blacklisted_users,
			target.id,
			now
		);

		// A block with an end can be replaced, but one without an end is asked for again.
		if (blacklisted && current?.until === null && duration === null)
			return config.render("message_report.already_blacklisted", variables);

		if (!blacklisted && !current)
			return config.render("message_report.not_blacklisted", variables);

		const until = duration === null ? null : Math.floor((now + duration) / 1_000);
		const updated = structuredClone(config.data) as RawGuildConfig;

		updated.message_reports.blacklisted_users = setReportBlock(
			updated.message_reports.blacklisted_users,
			target.id,
			blacklisted ? until : undefined,
			now
		);

		await ConfigManager.setGuildConfig(config.id, updated);

		return blacklisted
			? config.render("message_report.blacklisted", {
					...variables,
					message_report_block_until: until
				})
			: config.render("message_report.unblacklisted", variables);
	}
}
