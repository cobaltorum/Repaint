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
import { ChatInputCommandInteraction } from "@repaint/discord-core";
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
import { Command } from "@handlers/Commands.js";
import { MessageReportManager } from "@lib/reports/MessageReports.js";

export default class Reports extends Command {
	public constructor() {
		super({
			name: "reports",
			category: "Moderation",
			examples: ["search", "blacklist user:@member"],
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

		if (!MessageReportManager.isConfigured(config))
			return config.render(
				"message_report.not_configured",
				createRequesterUserVariables(interaction.user)
			);

		const reviewerVariables = createReviewerMemberVariables(interaction.member);

		if (!MessageReportManager.canReview(interaction.member, config))
			return config.render(
				"message_report.management_permission_denied",
				reviewerVariables
			);

		const subcommand = interaction.options.getSubcommand(true);

		switch (subcommand) {
			case "blacklist":
				return Reports._setBlacklist(interaction, config, true);

			case "unblacklist":
				return Reports._setBlacklist(interaction, config, false);

			case "search":
				return searchReports({
					config,
					reviewer: interaction.member,
					targetId: interaction.options.getUser("user")?.id ?? null,
					page: 1
				});

			case "leaderboard":
				return renderLeaderboard({
					config,
					reviewer: interaction.member,
					query: interaction.options.getString(
						"query",
						true
					) as MessageReportLeaderboardValue
				});

			default:
				throw new Error(`Unknown reports subcommand "${subcommand}".`);
		}
	}

	/**
	 * Updates the configured report blacklist.
	 *
	 * @param interaction The management interaction containing the target user.
	 * @param config The current guild configuration.
	 * @param blacklisted Whether the target should be added or removed.
	 * @returns The rendered blacklist update response.
	 */
	private static async _setBlacklist(
		interaction: ChatInputCommandInteraction<"guild">,
		config: GuildConfig,
		blacklisted: boolean
	): Promise<ResponseRenderResult> {
		const target = interaction.options.getUser("user", true);
		const variables = {
			...createReviewerMemberVariables(interaction.member),
			...createTargetUserVariables(target)
		};

		if (blacklisted && target.id === interaction.user.id)
			return config.render("message_report.blacklist_self", variables);

		const given = blacklisted ? interaction.options.getString("duration") : null;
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
