import { ResponseRenderResult, createExecutorMemberVariables } from "@repaint/responses";
import { ChatInputCommandInteraction, GuildMessage, Member } from "@repaint/discord-core";
import {
	ApplicationCommandOptionType,
	ApplicationCommandType,
	ApplicationIntegrationType,
	InteractionContextType,
	PermissionFlagsBits,
	RESTPostAPIApplicationCommandsJSONBody
} from "@discordjs/core";
import { MaximumMuteDuration, MinimumMuteDuration, parseDuration } from "@repaint/utils";
import ms from "ms";
import { truncate } from "@lib/Utils.js";
import {
	canUseQuickMutes,
	canUseQuickPurges,
	QuickActionStore,
	QuickActionManager
} from "@lib/QuickActions.js";
import { GuildConfig } from "@config/GuildConfig.js";
import { Args } from "@handlers/Arguments.js";
import { Command } from "@handlers/Commands.js";

/**
 * The longest reason a quick mute may record.
 */
const MaximumReasonLength = 1_024;

/**
 * The values a quick action subcommand was given, null for each one it wasn't.
 */
interface QuickActionInput {
	readonly reaction: string | null;
	readonly duration: string | null;
	readonly reason: string | null;
	/** How many messages a quick purge deletes, or a quick mute purges. */
	readonly purgeAmount: number | null;
}

export default class QuickActions extends Command {
	public constructor() {
		super({
			name: "quick",
			category: "Moderation",
			examples: [
				"mutes add 🔇 1h Spamming --purge_amount 10",
				"purges add 🧹 50",
				"mutes list",
				"purges remove 🧹"
			],
			description: "Manage your reaction-triggered moderation actions.",
			acknowledgement: "defer",
			flags: [{ keys: ["purge_amount", "purge", "p"], parseValue: true }]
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
					name: "mutes",
					description: "Manage your quick mute reactions.",
					type: ApplicationCommandOptionType.SubcommandGroup,
					options: [
						{
							name: "add",
							description: "Add a quick mute reaction.",
							type: ApplicationCommandOptionType.Subcommand,
							options: [
								{
									name: "reaction",
									description:
										"The Unicode or server emoji that triggers the mute.",
									type: ApplicationCommandOptionType.String,
									required: true
								},
								{
									name: "duration",
									description:
										"The mute duration, between 1 minute and 28 days.",
									type: ApplicationCommandOptionType.String,
									required: true
								},
								{
									name: "reason",
									description:
										"The reason recorded when the mute executes.",
									type: ApplicationCommandOptionType.String,
									required: true,
									min_length: 1,
									max_length: 1_024
								},
								{
									name: "purge_amount",
									description:
										"Recent target messages to delete when the mute executes.",
									type: ApplicationCommandOptionType.Integer,
									min_value: 0,
									max_value: 500
								}
							]
						},
						{
							name: "remove",
							description: "Remove a quick mute reaction.",
							type: ApplicationCommandOptionType.Subcommand,
							options: [
								this._reactionOption("The quick mute reaction to remove.")
							]
						},
						{
							name: "list",
							description: "List your quick mute reactions.",
							type: ApplicationCommandOptionType.Subcommand
						},
						{
							name: "clear",
							description: "Clear all of your quick mute reactions.",
							type: ApplicationCommandOptionType.Subcommand
						}
					]
				},
				{
					name: "purges",
					description: "Manage your quick purge reactions.",
					type: ApplicationCommandOptionType.SubcommandGroup,
					options: [
						{
							name: "add",
							description: "Add a quick purge reaction.",
							type: ApplicationCommandOptionType.Subcommand,
							options: [
								this._reactionOption(
									"The Unicode or server emoji that triggers the purge."
								),
								{
									name: "amount",
									description:
										"The number of recent target messages to delete.",
									type: ApplicationCommandOptionType.Integer,
									required: true,
									min_value: 1,
									max_value: 500
								}
							]
						},
						{
							name: "remove",
							description: "Remove a quick purge reaction.",
							type: ApplicationCommandOptionType.Subcommand,
							options: [
								this._reactionOption("The quick purge reaction to remove.")
							]
						},
						{
							name: "list",
							description: "List your quick purge reactions.",
							type: ApplicationCommandOptionType.Subcommand
						},
						{
							name: "clear",
							description: "Clear all of your quick purge reactions.",
							type: ApplicationCommandOptionType.Subcommand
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
		const group = interaction.options.getSubcommandGroup(true);

		return this._execute(
			interaction.member,
			config,
			group,
			interaction.options.getSubcommand(true),
			{
				reaction: interaction.options.getString("reaction"),
				duration: interaction.options.getString("duration"),
				reason: interaction.options.getString("reason"),
				purgeAmount: interaction.options.getInteger(
					group === "purges" ? "amount" : "purge_amount"
				)
			}
		);
	}

	public async executeMessage(
		message: GuildMessage,
		args: Args,
		config: GuildConfig
	): Promise<ResponseRenderResult | null> {
		const group = args.getString()?.toLowerCase();
		const subcommand = args.getString()?.toLowerCase();

		if (group !== "mutes" && group !== "purges") return null; // Unknown subcommands are ignored.
		if (!["add", "remove", "list", "clear"].includes(subcommand!)) return null;

		const isAdd = subcommand === "add";
		const reaction =
			subcommand === "add" || subcommand === "remove" ? args.getString() : null;
		const duration = isAdd && group === "mutes" ? args.getDuration() : null;
		const purgeAmount =
			group === "purges" ? args.getString() : args.getOption("purge_amount", "purge", "p");

		return this._execute(message.member!, config, group, subcommand!, {
			reaction,
			duration,
			reason: isAdd && group === "mutes" ? args.restString() : null,
			// A bad amount becomes NaN, which the handlers reject.
			purgeAmount: isAdd && purgeAmount !== null ? Number(purgeAmount) : null
		});
	}

	/**
	 * Checks that the member may manage the group, then runs the subcommand.
	 *
	 * @param member The member managing their quick actions.
	 * @param config The guild configuration controlling quick actions.
	 * @param group The quick action group.
	 * @param subcommand The selected operation.
	 * @param input The values the subcommand was given.
	 * @returns The rendered operation result.
	 */
	private async _execute(
		member: Member,
		config: GuildConfig,
		group: string,
		subcommand: string,
		input: QuickActionInput
	): Promise<ResponseRenderResult> {
		if (group === "mutes") {
			if (!config.data.quick_actions.mutes.enabled)
				return config.render("quick.mutes_unavailable", {});

			if (!canUseQuickMutes(member, config)) {
				return config.render(
					"quick.mutes_permission",
					createExecutorMemberVariables(member)
				);
			}

			return this._handleMutes(member, config, subcommand, input);
		}

		if (group === "purges") {
			if (!config.data.quick_actions.purges.enabled)
				return config.render("quick.purges_unavailable", {});

			if (!canUseQuickPurges(member, config)) {
				return config.render(
					"quick.purges_permission",
					createExecutorMemberVariables(member)
				);
			}

			return this._handlePurges(member, config, subcommand, input);
		}

		throw new Error(`Unknown quick action group "${group}".`);
	}

	/**
	 * Handles a quick mute configuration subcommand.
	 *
	 * @param member The member managing their quick mutes.
	 * @param config The guild configuration controlling quick mutes.
	 * @param subcommand The selected operation.
	 * @param input The values the subcommand was given.
	 * @returns The rendered operation result.
	 */
	private async _handleMutes(
		member: Member,
		config: GuildConfig,
		subcommand: string,
		input: QuickActionInput
	): Promise<ResponseRenderResult> {
		if (subcommand === "list") return this._listMutes(member, config);

		if (subcommand === "clear") {
			const count = await QuickActionStore.clearQuickMutes(member.guildId, member.id);

			return count === 0
				? config.render("quick.mutes_empty", {})
				: config.render("quick.mutes_cleared", { action_count: count });
		}

		const reaction =
			input.reaction === null
				? null
				: QuickActionManager.validateReaction(member.guildId, input.reaction);
		if (!reaction) return config.render("quick.invalid_emoji", {});

		const variables = {
			reaction: reaction.identifier,
			reaction_display: reaction.display
		};

		if (subcommand === "remove") {
			const removed = await QuickActionStore.deleteQuickMute(
				member.guildId,
				member.id,
				reaction.identifier
			);

			return config.render(
				removed ? "quick.mute_removed" : "quick.mute_missing",
				variables
			);
		}

		if (subcommand !== "add")
			throw new Error(`Unknown quick mute subcommand "${subcommand}".`);

		const existing = await QuickActionStore.getQuickMute(
			member.guildId,
			member.id,
			reaction.identifier
		);
		if (existing) return config.render("quick.mute_exists", variables);

		const actions = await QuickActionStore.listQuickMutes(member.guildId, member.id);
		if (
			actions.length >=
			config.clamp(
				"quick_actions_per_member",
				config.data.quick_actions.max_actions_per_user
			)
		) {
			return config.render("quick.action_limit", {
				action_name: "quick mutes",
				maximum_actions: config.clamp(
					"quick_actions_per_member",
					config.data.quick_actions.max_actions_per_user
				)
			});
		}

		const durationMs = input.duration === null ? null : parseDuration(input.duration);
		if (
			durationMs === null ||
			durationMs < MinimumMuteDuration ||
			durationMs > MaximumMuteDuration
		) {
			return config.render("quick.mute_invalid_duration", {});
		}

		const purgeAmount = input.purgeAmount ?? 0;
		if (!Number.isInteger(purgeAmount) || purgeAmount < 0)
			return config.render("quick.purge_amount_invalid", {});
		if (purgeAmount > config.data.quick_actions.mutes.purge_limit) {
			return config.render("quick.mute_purge_limit", {
				maximum_purge: config.data.quick_actions.mutes.purge_limit
			});
		}

		// A slash command enforces the length; a message doesn't.
		const reason = input.reason;
		if (!reason || reason.length > MaximumReasonLength)
			return config.render("quick.mute_reason_length", {});

		await QuickActionStore.createQuickMute({
			guildId: member.guildId,
			userId: member.id,
			reaction: reaction.identifier,
			durationMs,
			reason,
			purgeAmount
		});

		return config.render("quick.mute_added", {
			...variables,
			duration_ms: durationMs,
			duration: ms(durationMs, { long: true }),
			reason,
			purge_amount: purgeAmount
		});
	}

	/**
	 * Handles a quick purge configuration subcommand.
	 *
	 * @param member The member managing their quick purges.
	 * @param config The guild configuration controlling quick purges.
	 * @param subcommand The selected operation.
	 * @param input The values the subcommand was given.
	 * @returns The rendered operation result.
	 */
	private async _handlePurges(
		member: Member,
		config: GuildConfig,
		subcommand: string,
		input: QuickActionInput
	): Promise<ResponseRenderResult> {
		if (subcommand === "list") return this._listPurges(member, config);

		if (subcommand === "clear") {
			const count = await QuickActionStore.clearQuickPurges(member.guildId, member.id);

			return count === 0
				? config.render("quick.purges_empty", {})
				: config.render("quick.purges_cleared", { action_count: count });
		}

		const reaction =
			input.reaction === null
				? null
				: QuickActionManager.validateReaction(member.guildId, input.reaction);
		if (!reaction) return config.render("quick.invalid_emoji", {});

		const variables = {
			reaction: reaction.identifier,
			reaction_display: reaction.display
		};

		if (subcommand === "remove") {
			const removed = await QuickActionStore.deleteQuickPurge(
				member.guildId,
				member.id,
				reaction.identifier
			);

			return config.render(
				removed ? "quick.purge_removed" : "quick.purge_missing",
				variables
			);
		}

		if (subcommand !== "add")
			throw new Error(`Unknown quick purge subcommand "${subcommand}".`);

		const existing = await QuickActionStore.getQuickPurge(
			member.guildId,
			member.id,
			reaction.identifier
		);
		if (existing) return config.render("quick.purge_exists", variables);

		const actions = await QuickActionStore.listQuickPurges(member.guildId, member.id);
		if (
			actions.length >=
			config.clamp(
				"quick_actions_per_member",
				config.data.quick_actions.max_actions_per_user
			)
		) {
			return config.render("quick.action_limit", {
				action_name: "quick purges",
				maximum_actions: config.clamp(
					"quick_actions_per_member",
					config.data.quick_actions.max_actions_per_user
				)
			});
		}

		const purgeAmount = input.purgeAmount;
		if (purgeAmount === null || !Number.isInteger(purgeAmount) || purgeAmount < 1)
			return config.render("quick.purge_amount_invalid", {});
		if (purgeAmount > config.data.quick_actions.purges.maximum) {
			return config.render("quick.purge_limit", {
				maximum_purge: config.data.quick_actions.purges.maximum
			});
		}

		await QuickActionStore.createQuickPurge({
			guildId: member.guildId,
			userId: member.id,
			reaction: reaction.identifier,
			purgeAmount
		});

		return config.render("quick.purge_added", {
			...variables,
			purge_amount: purgeAmount
		});
	}

	/**
	 * Renders the invoking member's quick mute list.
	 *
	 * @param member The member whose quick mutes are listed.
	 * @param config The guild configuration used to render the response.
	 * @returns The rendered quick mute list or empty-state response.
	 */
	private async _listMutes(member: Member, config: GuildConfig): Promise<ResponseRenderResult> {
		const actions = await QuickActionStore.listQuickMutes(member.guildId, member.id);
		if (actions.length === 0) return config.render("quick.mutes_empty", {});

		const lines = actions.map(action => {
			const reaction = QuickActionManager.displayReaction(member.guildId, action.reaction);
			const purge = action.purge_amount > 0 ? ` · purge ${action.purge_amount}` : "";
			const reason = truncate(action.reason.replaceAll("`", "'"), 256);
			return `${reaction} → **${ms(Number(action.duration_ms), { long: true })}**${purge}\n└ ${reason}`;
		});

		return config.render("quick.mutes_list", {
			action_count: actions.length,
			actions: truncate(lines.join("\n\n"), 4_096)
		});
	}

	/**
	 * Renders the invoking member's quick purge list.
	 *
	 * @param member The member whose quick purges are listed.
	 * @param config The guild configuration used to render the response.
	 * @returns The rendered quick purge list or empty-state response.
	 */
	private async _listPurges(member: Member, config: GuildConfig): Promise<ResponseRenderResult> {
		const actions = await QuickActionStore.listQuickPurges(member.guildId, member.id);
		if (actions.length === 0) return config.render("quick.purges_empty", {});

		const lines = actions.map(action => {
			const reaction = QuickActionManager.displayReaction(member.guildId, action.reaction);
			return `${reaction} → **${action.purge_amount} messages**`;
		});

		return config.render("quick.purges_list", {
			action_count: actions.length,
			actions: truncate(lines.join("\n"), 4_096)
		});
	}

	/**
	 * Creates the shared reaction string option used by add and remove commands.
	 *
	 * @param description The option description shown by Discord.
	 * @returns The reaction application-command option.
	 */
	private _reactionOption(description: string) {
		return {
			name: "reaction",
			description,
			type: ApplicationCommandOptionType.String,
			required: true
		} as const;
	}
}
