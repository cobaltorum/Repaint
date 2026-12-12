import { ResponseRenderResult, createExecutorMemberVariables } from "@repaint/responses";
import { ChatInputCommandInteraction } from "@repaint/discord-core";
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
import { Command } from "@handlers/Commands.js";

export default class QuickActions extends Command {
	public constructor() {
		super({
			name: "quick",
			category: "Moderation",
			examples: ["mutes list", "purges list"],
			description: "Manage your reaction-triggered moderation actions.",
			acknowledgement: "defer"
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
		const subcommand = interaction.options.getSubcommand(true);

		if (group === "mutes") {
			if (!config.data.quick_actions.mutes.enabled)
				return config.render("quick.mutes_unavailable", {});

			if (!canUseQuickMutes(interaction.member, config)) {
				return config.render(
					"quick.mutes_permission",
					createExecutorMemberVariables(interaction.member)
				);
			}

			return this._handleMutes(interaction, config, subcommand);
		}

		if (group === "purges") {
			if (!config.data.quick_actions.purges.enabled)
				return config.render("quick.purges_unavailable", {});

			if (!canUseQuickPurges(interaction.member, config)) {
				return config.render(
					"quick.purges_permission",
					createExecutorMemberVariables(interaction.member)
				);
			}

			return this._handlePurges(interaction, config, subcommand);
		}

		throw new Error(`Unknown quick action group "${group}".`);
	}

	/**
	 * Handles a quick mute configuration subcommand.
	 *
	 * @param interaction The guild interaction that invoked the command.
	 * @param config The guild configuration controlling quick mutes.
	 * @param subcommand The selected operation.
	 * @returns The rendered operation result.
	 */
	private async _handleMutes(
		interaction: ChatInputCommandInteraction<"guild">,
		config: GuildConfig,
		subcommand: string
	): Promise<ResponseRenderResult> {
		if (subcommand === "list") return this._listMutes(interaction, config);

		if (subcommand === "clear") {
			const count = await QuickActionStore.clearQuickMutes(
				interaction.guildId,
				interaction.user.id
			);

			return count === 0
				? config.render("quick.mutes_empty", {})
				: config.render("quick.mutes_cleared", { action_count: count });
		}

		const reaction = QuickActionManager.validateReaction(
			interaction.guildId,
			interaction.options.getString("reaction", true)
		);
		if (!reaction) return config.render("quick.invalid_emoji", {});

		const variables = {
			reaction: reaction.identifier,
			reaction_display: reaction.display
		};

		if (subcommand === "remove") {
			const removed = await QuickActionStore.deleteQuickMute(
				interaction.guildId,
				interaction.user.id,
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
			interaction.guildId,
			interaction.user.id,
			reaction.identifier
		);
		if (existing) return config.render("quick.mute_exists", variables);

		const actions = await QuickActionStore.listQuickMutes(
			interaction.guildId,
			interaction.user.id
		);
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

		const durationMs = parseDuration(interaction.options.getString("duration", true));
		if (
			durationMs === null ||
			durationMs < MinimumMuteDuration ||
			durationMs > MaximumMuteDuration
		) {
			return config.render("quick.mute_invalid_duration", {});
		}

		const purgeAmount = interaction.options.getInteger("purge_amount") ?? 0;
		if (purgeAmount > config.data.quick_actions.mutes.purge_limit) {
			return config.render("quick.mute_purge_limit", {
				maximum_purge: config.data.quick_actions.mutes.purge_limit
			});
		}

		const reason = interaction.options.getString("reason", true);

		await QuickActionStore.createQuickMute({
			guildId: interaction.guildId,
			userId: interaction.user.id,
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
	 * @param interaction The guild interaction that invoked the command.
	 * @param config The guild configuration controlling quick purges.
	 * @param subcommand The selected operation.
	 * @returns The rendered operation result.
	 */
	private async _handlePurges(
		interaction: ChatInputCommandInteraction<"guild">,
		config: GuildConfig,
		subcommand: string
	): Promise<ResponseRenderResult> {
		if (subcommand === "list") return this._listPurges(interaction, config);

		if (subcommand === "clear") {
			const count = await QuickActionStore.clearQuickPurges(
				interaction.guildId,
				interaction.user.id
			);

			return count === 0
				? config.render("quick.purges_empty", {})
				: config.render("quick.purges_cleared", { action_count: count });
		}

		const reaction = QuickActionManager.validateReaction(
			interaction.guildId,
			interaction.options.getString("reaction", true)
		);
		if (!reaction) return config.render("quick.invalid_emoji", {});

		const variables = {
			reaction: reaction.identifier,
			reaction_display: reaction.display
		};

		if (subcommand === "remove") {
			const removed = await QuickActionStore.deleteQuickPurge(
				interaction.guildId,
				interaction.user.id,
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
			interaction.guildId,
			interaction.user.id,
			reaction.identifier
		);
		if (existing) return config.render("quick.purge_exists", variables);

		const actions = await QuickActionStore.listQuickPurges(
			interaction.guildId,
			interaction.user.id
		);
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

		const purgeAmount = interaction.options.getInteger("amount", true);
		if (purgeAmount > config.data.quick_actions.purges.maximum) {
			return config.render("quick.purge_limit", {
				maximum_purge: config.data.quick_actions.purges.maximum
			});
		}

		await QuickActionStore.createQuickPurge({
			guildId: interaction.guildId,
			userId: interaction.user.id,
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
	 * @param interaction The guild interaction that invoked the command.
	 * @param config The guild configuration used to render the response.
	 * @returns The rendered quick mute list or empty-state response.
	 */
	private async _listMutes(
		interaction: ChatInputCommandInteraction<"guild">,
		config: GuildConfig
	): Promise<ResponseRenderResult> {
		const actions = await QuickActionStore.listQuickMutes(
			interaction.guildId,
			interaction.user.id
		);
		if (actions.length === 0) return config.render("quick.mutes_empty", {});

		const lines = actions.map(action => {
			const reaction = QuickActionManager.displayReaction(
				interaction.guildId,
				action.reaction
			);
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
	 * @param interaction The guild interaction that invoked the command.
	 * @param config The guild configuration used to render the response.
	 * @returns The rendered quick purge list or empty-state response.
	 */
	private async _listPurges(
		interaction: ChatInputCommandInteraction<"guild">,
		config: GuildConfig
	): Promise<ResponseRenderResult> {
		const actions = await QuickActionStore.listQuickPurges(
			interaction.guildId,
			interaction.user.id
		);
		if (actions.length === 0) return config.render("quick.purges_empty", {});

		const lines = actions.map(action => {
			const reaction = QuickActionManager.displayReaction(
				interaction.guildId,
				action.reaction
			);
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
