import { ResponseRenderResult } from "@repaint/responses";
import { ChatInputCommandInteraction, GuildMessage, Member, User } from "@repaint/discord-core";
import {
	ApplicationCommandOptionType,
	ApplicationCommandType,
	ApplicationIntegrationType,
	InteractionContextType,
	PermissionFlagsBits,
	RESTPostAPIApplicationCommandsJSONBody
} from "@discordjs/core";
import { validateRegex } from "@repaint/utils";
import { truncate } from "@lib/Utils.js";
import { Args } from "@handlers/Arguments.js";
import { Command } from "@handlers/Commands.js";
import { HighlightManager, HighlightChannelScopeType, HighlightSettings } from "@lib/Highlights.js";
import { GuildConfig } from "@config/GuildConfig.js";

/**
 * The maximum source length accepted for one highlight pattern.
 */
const MaximumPatternLength = 512;

/**
 * The subcommands inside the pattern, channel, and user groups.
 */
const GROUP_ACTIONS = ["add", "remove", "clear"] as const;

/**
 * A subcommand inside the pattern, channel, or user group.
 */
type GroupAction = (typeof GROUP_ACTIONS)[number];

/**
 * A highlight channel as either kind of command gives it.
 */
interface ScopeChannel {
	readonly id: string;
	readonly name?: string | null;
}

export default class Highlights extends Command {
	public constructor() {
		super({
			name: "highlights",
			examples: [
				"pattern add hello",
				"channel add #general include",
				"user add @member",
				"list"
			],
			description: "Manage your message highlight notifications."
		});
	}

	public registerApplicationCommand(): RESTPostAPIApplicationCommandsJSONBody {
		return {
			name: this.name,
			type: ApplicationCommandType.ChatInput,
			contexts: [InteractionContextType.Guild],
			integration_types: [ApplicationIntegrationType.GuildInstall],
			default_member_permissions: PermissionFlagsBits.ManageMessages.toString(),
			description: this.description,
			options: [
				{
					name: "pattern",
					description: "Manage your highlight patterns.",
					type: ApplicationCommandOptionType.SubcommandGroup,
					options: [
						{
							name: "add",
							description: "Add a case-insensitive regular expression.",
							type: ApplicationCommandOptionType.Subcommand,
							options: [
								{
									name: "pattern",
									description: "The regular expression to add.",
									type: ApplicationCommandOptionType.String,
									required: true,
									min_length: 1,
									max_length: MaximumPatternLength
								}
							]
						},
						{
							name: "remove",
							description: "Remove a highlight pattern.",
							type: ApplicationCommandOptionType.Subcommand,
							options: [
								{
									name: "pattern",
									description: "The exact pattern to remove.",
									type: ApplicationCommandOptionType.String,
									required: true,
									min_length: 1,
									max_length: MaximumPatternLength
								}
							]
						},
						{
							name: "clear",
							description: "Clear all of your highlight patterns.",
							type: ApplicationCommandOptionType.Subcommand
						}
					]
				},
				{
					name: "channel",
					description: "Manage where your highlights can trigger.",
					type: ApplicationCommandOptionType.SubcommandGroup,
					options: [
						{
							name: "add",
							description:
								"Include or exclude a channel, thread, or category.",
							type: ApplicationCommandOptionType.Subcommand,
							options: [
								{
									name: "channel",
									description:
										"The channel, thread, or category to scope.",
									type: ApplicationCommandOptionType.Channel,
									required: true
								},
								{
									name: "type",
									description:
										"Whether to include or exclude this location.",
									type: ApplicationCommandOptionType.Integer,
									required: true,
									choices: [
										{
											name: "Include",
											value: HighlightChannelScopeType.Include
										},
										{
											name: "Exclude",
											value: HighlightChannelScopeType.Exclude
										}
									]
								}
							]
						},
						{
							name: "remove",
							description: "Remove a channel scope.",
							type: ApplicationCommandOptionType.Subcommand,
							options: [
								{
									name: "channel",
									description:
										"The channel, thread, or category to remove.",
									type: ApplicationCommandOptionType.Channel,
									required: true
								}
							]
						},
						{
							name: "clear",
							description: "Clear all of your highlight channel scopes.",
							type: ApplicationCommandOptionType.Subcommand
						}
					]
				},
				{
					name: "user",
					description: "Manage users blocked from triggering your highlights.",
					type: ApplicationCommandOptionType.SubcommandGroup,
					options: [
						{
							name: "add",
							description: "Block a user from triggering your highlights.",
							type: ApplicationCommandOptionType.Subcommand,
							options: [
								{
									name: "user",
									description: "The user to block.",
									type: ApplicationCommandOptionType.User,
									required: true
								}
							]
						},
						{
							name: "remove",
							description: "Allow a blocked user to trigger your highlights.",
							type: ApplicationCommandOptionType.Subcommand,
							options: [
								{
									name: "user",
									description: "The user to remove from your blacklist.",
									type: ApplicationCommandOptionType.User,
									required: true
								}
							]
						},
						{
							name: "clear",
							description: "Clear your highlight user blacklist.",
							type: ApplicationCommandOptionType.Subcommand
						}
					]
				},
				{
					name: "list",
					description: "List your current highlight settings.",
					type: ApplicationCommandOptionType.Subcommand
				},
				{
					name: "clear",
					description: "Clear all of your highlight settings.",
					type: ApplicationCommandOptionType.Subcommand
				}
			]
		};
	}

	public async executeInteraction(
		interaction: ChatInputCommandInteraction<"guild">,
		config: GuildConfig
	): Promise<ResponseRenderResult> {
		if (!config.data.highlights.enabled) return config.render("highlights.unavailable", {});

		const group = interaction.options.getSubcommandGroup();
		const subcommand = interaction.options.getSubcommand();
		const member = interaction.member;

		if (group === "pattern")
			return this._handlePattern(
				member,
				config,
				subcommand,
				interaction.options.getString("pattern")
			);
		if (group === "channel")
			return this._handleChannel(
				member,
				config,
				subcommand,
				interaction.options.getChannel("channel"),
				interaction.options.getInteger("type") as HighlightChannelScopeType | null
			);
		if (group === "user")
			return this._handleUser(
				member,
				config,
				subcommand,
				interaction.options.getUser("user")
			);
		if (subcommand === "list") return this._list(member, config);
		if (subcommand === "clear") return this._clear(member, config);

		throw new Error(`Unknown highlights subcommand "${subcommand}".`);
	}

	public async executeMessage(
		message: GuildMessage,
		args: Args,
		config: GuildConfig
	): Promise<ResponseRenderResult | null> {
		if (!config.data.highlights.enabled) return config.render("highlights.unavailable", {});

		const member = message.member!;
		const group = args.getString()?.toLowerCase();

		if (group === "list") return this._list(member, config);
		if (group === "clear") return this._clear(member, config);
		if (group !== "pattern" && group !== "channel" && group !== "user") return null; // Unknown subcommands are ignored.

		const action = args.getString()?.toLowerCase();

		if (!GROUP_ACTIONS.includes(action as GroupAction)) return null;
		if (action === "clear") {
			if (group === "pattern") return this._handlePattern(member, config, action, null);
			if (group === "channel")
				return this._handleChannel(member, config, action, null, null);
			return this._handleUser(member, config, action, null);
		}

		if (group === "pattern")
			return this._handlePattern(member, config, action!, args.restString());

		if (group === "user")
			return this._handleUser(member, config, action!, await args.getUser());

		const channel = await args.getChannel();
		const type = args.getString()?.toLowerCase();

		return this._handleChannel(
			member,
			config,
			action!,
			channel,
			type === "include"
				? HighlightChannelScopeType.Include
				: type === "exclude"
					? HighlightChannelScopeType.Exclude
					: null
		);
	}

	/**
	 * Handles a pattern-management subcommand.
	 *
	 * @param member The member whose highlights change.
	 * @param config The guild configuration.
	 * @param subcommand The selected subcommand.
	 * @param pattern The pattern given, or null when none was.
	 * @returns The rendered operation result.
	 */
	private async _handlePattern(
		member: Member,
		config: GuildConfig,
		subcommand: string,
		pattern: string | null
	): Promise<ResponseRenderResult> {
		const settings = await HighlightManager.getSettings(member.guildId, member.id);

		if (subcommand === "clear") {
			if (settings.patterns.length === 0)
				return config.render("highlights.patterns_empty", {});

			await HighlightManager.setPatterns(member.guildId, member.id, []);
			return config.render("highlights.patterns_cleared", {
				pattern_count: settings.patterns.length
			});
		}

		// A slash command enforces the length; a message doesn't.
		if (!pattern || pattern.length > MaximumPatternLength)
			return config.render("highlights.pattern_length", {});

		const variables = { highlight_pattern: pattern };

		if (subcommand === "add") {
			try {
				validateRegex(pattern, { caseInsensitive: true });
			} catch {
				return config.render("highlights.pattern_invalid", variables);
			}

			if (
				settings.patterns.length >=
				config.clamp("highlight_patterns", config.data.highlights.max_patterns)
			)
				return config.render("highlights.pattern_limit", {
					maximum_patterns: config.clamp(
						"highlight_patterns",
						config.data.highlights.max_patterns
					)
				});

			if (settings.patterns.includes(pattern))
				return config.render("highlights.pattern_exists", variables);

			await HighlightManager.setPatterns(
				member.guildId,
				member.id,
				settings.patterns.concat(pattern)
			);
			return config.render("highlights.pattern_added", variables);
		}

		if (subcommand === "remove") {
			if (!settings.patterns.includes(pattern))
				return config.render("highlights.pattern_missing", variables);

			await HighlightManager.setPatterns(
				member.guildId,
				member.id,
				settings.patterns.filter(entry => entry !== pattern)
			);

			return config.render("highlights.pattern_removed", variables);
		}

		throw new Error(`Unknown highlights pattern subcommand "${subcommand}".`);
	}

	/**
	 * Handles a channel-scope subcommand.
	 *
	 * @param member The member whose highlights change.
	 * @param config The guild configuration.
	 * @param subcommand The selected subcommand.
	 * @param channel The channel given, or null when none was found.
	 * @param type Whether to include or exclude the channel, or null when not given.
	 * @returns The rendered operation result.
	 */
	private async _handleChannel(
		member: Member,
		config: GuildConfig,
		subcommand: string,
		channel: ScopeChannel | null,
		type: HighlightChannelScopeType | null
	): Promise<ResponseRenderResult> {
		const settings = await HighlightManager.getSettings(member.guildId, member.id);

		if (subcommand === "clear") {
			if (settings.channelScopes.length === 0)
				return config.render("highlights.channels_empty", {});

			await HighlightManager.clearChannelScopes(member.guildId, member.id);
			return config.render("highlights.channels_cleared", {
				channel_count: settings.channelScopes.length
			});
		}

		if (!channel) return config.render("highlights.channel_not_found", {});

		const scope = settings.channelScopes.find(entry => entry.channelId === channel.id);
		const variables = {
			channel_id: channel.id,
			channel_name: channel.name ?? "Unknown Channel",
			channel_mention: `<#${channel.id}>`,
			scope_type:
				scope?.type === HighlightChannelScopeType.Include ? "Included" : "Excluded"
		};

		if (subcommand === "add") {
			if (type === null) return config.render("highlights.channel_type_required", {});
			if (scope) return config.render("highlights.channel_exists", variables);

			await HighlightManager.addChannelScope(member.guildId, member.id, channel.id, type);

			return config.render("highlights.channel_added", {
				...variables,
				scope_type: type === HighlightChannelScopeType.Include ? "Included" : "Excluded"
			});
		}

		if (subcommand === "remove") {
			if (!scope) return config.render("highlights.channel_missing", variables);

			await HighlightManager.removeChannelScope(member.guildId, member.id, channel.id);

			return config.render("highlights.channel_removed", {
				...variables,
				scope_type:
					scope.type === HighlightChannelScopeType.Include ? "Included" : "Excluded"
			});
		}

		throw new Error(`Unknown highlights channel subcommand "${subcommand}".`);
	}

	/**
	 * Handles a user-blacklist subcommand.
	 *
	 * @param member The member whose highlights change.
	 * @param config The guild configuration.
	 * @param subcommand The selected subcommand.
	 * @param user The user given, or null when none was found.
	 * @returns The rendered operation result.
	 */
	private async _handleUser(
		member: Member,
		config: GuildConfig,
		subcommand: string,
		user: User | null
	): Promise<ResponseRenderResult> {
		const settings = await HighlightManager.getSettings(member.guildId, member.id);

		if (subcommand === "clear") {
			if (settings.userBlacklist.length === 0)
				return config.render("highlights.users_empty", {});

			await HighlightManager.setUserBlacklist(member.guildId, member.id, []);
			return config.render("highlights.users_cleared", {
				user_count: settings.userBlacklist.length
			});
		}

		if (!user) return config.render("highlights.user_not_found", {});

		const variables = this._createUserVariables(user);

		if (subcommand === "add") {
			if (user.id === member.id) return config.render("highlights.user_self", variables);

			if (settings.userBlacklist.includes(user.id))
				return config.render("highlights.user_exists", variables);

			await HighlightManager.setUserBlacklist(
				member.guildId,
				member.id,
				settings.userBlacklist.concat(user.id)
			);

			return config.render("highlights.user_added", variables);
		}

		if (subcommand === "remove") {
			if (!settings.userBlacklist.includes(user.id))
				return config.render("highlights.user_missing", variables);

			await HighlightManager.setUserBlacklist(
				member.guildId,
				member.id,
				settings.userBlacklist.filter(id => id !== user.id)
			);

			return config.render("highlights.user_removed", variables);
		}

		throw new Error(`Unknown highlights user subcommand "${subcommand}".`);
	}

	/**
	 * Renders the invoking member's complete highlight settings.
	 *
	 * @param member The member whose highlights are shown.
	 * @param config The guild configuration.
	 * @returns The rendered settings response.
	 */
	private async _list(member: Member, config: GuildConfig): Promise<ResponseRenderResult> {
		const settings = await HighlightManager.getSettings(member.guildId, member.id);

		if (!this._hasSettings(settings)) return config.render("highlights.empty", {});

		const included = settings.channelScopes.filter(
			scope => scope.type === HighlightChannelScopeType.Include
		);
		const excluded = settings.channelScopes.filter(
			scope => scope.type === HighlightChannelScopeType.Exclude
		);

		return config.render("highlights.list", {
			pattern_count: settings.patterns.length,
			patterns: this._formatList(settings.patterns.map(pattern => `\`${pattern}\``)),
			included_channel_count: included.length,
			included_channels: this._formatList(included.map(scope => `<#${scope.channelId}>`)),
			excluded_channel_count: excluded.length,
			excluded_channels: this._formatList(excluded.map(scope => `<#${scope.channelId}>`)),
			blacklisted_user_count: settings.userBlacklist.length,
			blacklisted_users: this._formatList(
				settings.userBlacklist.map(userId => `<@${userId}>`)
			)
		});
	}

	/**
	 * Clears the invoking member's complete highlight settings.
	 *
	 * @param member The member whose highlights are cleared.
	 * @param config The guild configuration.
	 * @returns The rendered operation result.
	 */
	private async _clear(member: Member, config: GuildConfig): Promise<ResponseRenderResult> {
		const settings = await HighlightManager.getSettings(member.guildId, member.id);

		if (!this._hasSettings(settings)) return config.render("highlights.empty", {});

		await HighlightManager.clearSettings(member.guildId, member.id);
		return config.render("highlights.cleared", {});
	}

	/**
	 * Creates response variables for a user-blacklist operation.
	 *
	 * @param user The user involved in the operation.
	 * @returns The user's response variables.
	 */
	private _createUserVariables(user: User) {
		return {
			user_id: user.id,
			user_username: user.username,
			user_display_name: user.displayName,
			user_mention: user.toString()
		};
	}

	/**
	 * Checks whether a settings record contains any user-authored data.
	 *
	 * @param settings The settings to inspect.
	 * @returns Whether at least one pattern, scope, or blacklist entry exists.
	 */
	private _hasSettings(settings: HighlightSettings): boolean {
		return (
			settings.patterns.length > 0 ||
			settings.channelScopes.length > 0 ||
			settings.userBlacklist.length > 0
		);
	}

	/**
	 * Formats values for one Discord embed field.
	 *
	 * @param values The values to join.
	 * @returns A non-empty, field-safe list.
	 */
	private _formatList(values: readonly string[]): string {
		return truncate(values.join("\n") || "None", 1_024);
	}
}
