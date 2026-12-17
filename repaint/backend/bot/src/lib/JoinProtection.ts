import { Snowflake } from "@discordjs/core";
import { JoinProtectionAction, readDictionaries } from "@repaint/config";
import { AuditActorType, InfractionAction } from "@repaint/database";
import { createTargetMemberVariables } from "@repaint/responses";
import { CompiledRegexSet, compileRegexSet } from "@repaint/utils";
import { Member } from "@repaint/discord-core";
import ms from "ms";
import { matchesPatternThroughDisguises } from "@lib/NameRules.js";
import { sendLog } from "@lib/Logging.js";
import { captureError } from "@lib/Utils.js";
import { client } from "@root/Runtime.js";
import { GuildConfig } from "@config/GuildConfig.js";
import { AutomaticInfractions } from "@lib/infractions/Automatic.js";
import Lockdown from "@root/commands/Lockdown.js";
import { RiskManager } from "@lib/detection/managers/RiskManager.js";

/**
 * The reason recorded for members who join during a raid.
 */
const RAID_REASON = "Joined during a raid.";

/**
 * How each action is shown in logs.
 */
const ACTION_LABELS: Readonly<Record<JoinProtectionAction, string>> = {
	None: "None",
	AddRoles: "Add Roles",
	Kick: "Kick",
	Ban: "Ban"
};

/**
 * A guild's join protection settings as loaded from its configuration.
 */
type JoinProtectionSettings = GuildConfig["data"]["join_protection"];

/**
 * One member who joined recently.
 */
interface RecentJoin {
	/**
	 * The member who joined.
	 */
	readonly member: Member;

	/**
	 * When the member joined, in milliseconds since the epoch.
	 */
	readonly joinedAt: number;
}

/**
 * A guild's active raid mode.
 */
interface RaidMode {
	/**
	 * When raid mode ends, in milliseconds since the epoch.
	 */
	readonly endsAt: number;

	/**
	 * How many members got the raid action so far.
	 */
	memberCount: number;
}

/**
 * Screens new members and starts raid mode when many members join at once.
 *
 * @remarks Recent joins and raid mode live in memory. Each guild's events reach a single
 * process, and a restart only forgets a raid that is already underway.
 */
export class JoinProtectionManager {
	/**
	 * The members who joined each guild within its raid window.
	 */
	private static readonly _recentJoins = new Map<Snowflake, RecentJoin[]>();

	/**
	 * The guilds currently in raid mode.
	 */
	private static readonly _raids = new Map<Snowflake, RaidMode>();

	/**
	 * Compiled blocked-username patterns, kept for as long as the configuration that owns them.
	 */
	private static readonly _patterns = new WeakMap<
		JoinProtectionSettings,
		CompiledRegexSet | null
	>();

	/**
	 * Applies raid detection and screening to a member who just joined.
	 *
	 * @param member The member who joined.
	 * @param config The member's guild configuration.
	 * @returns Whether the member was kicked or banned, so later join handling can be skipped.
	 */
	/**
	 * Checks whether a server is in raid mode now.
	 *
	 * @param guildId The server.
	 * @returns Whether it is.
	 */
	public static isRaiding(guildId: Snowflake): boolean {
		return (JoinProtectionManager._raids.get(guildId)?.endsAt ?? 0) > Date.now();
	}

	public static async handleJoin(member: Member, config: GuildConfig): Promise<boolean> {
		const settings = config.data.join_protection;

		if (member.user.bot) return false;

		if (settings.detect_raids) {
			const isRaidMember = await JoinProtectionManager._detectRaid(member, config);
			if (isRaidMember) return JoinProtectionManager._isRemoval(settings.raid_action);
		}

		if (!settings.screen_joins) return false;

		const reason = JoinProtectionManager._screeningFailure(member, config);
		if (!reason) return false;

		RiskManager.joinCaught(member, "screening");

		await JoinProtectionManager._applyAction(
			member,
			settings.screening_action,
			settings.screening_roles,
			reason,
			config
		);
		await sendLog({
			config,
			category: "join_protection",
			key: "logging.join_screened",
			variables: {
				...createTargetMemberVariables(member),
				join_action: ACTION_LABELS[settings.screening_action],
				screening_reason: reason
			}
		});

		return JoinProtectionManager._isRemoval(settings.screening_action);
	}

	/**
	 * Records a join, starts raid mode when the burst reaches the threshold, and applies the
	 * raid action to the member when the guild is in raid mode.
	 *
	 * @param member The member who joined.
	 * @param config The member's guild configuration.
	 * @returns Whether the member joined during a raid.
	 */
	private static async _detectRaid(member: Member, config: GuildConfig): Promise<boolean> {
		const settings = config.data.join_protection;
		const guildId = member.guildId;
		const now = Date.now();
		const raid = JoinProtectionManager._raids.get(guildId);

		if (raid && raid.endsAt > now) {
			raid.memberCount++;
			await JoinProtectionManager._applyRaidAction(member, config);
			return true;
		}

		const recent = (JoinProtectionManager._recentJoins.get(guildId) ?? []).filter(
			join => now - join.joinedAt < settings.raid_join_window_ms
		);

		recent.push({ member, joinedAt: now });

		if (recent.length < settings.raid_join_threshold) {
			JoinProtectionManager._recentJoins.set(guildId, recent);
			return false;
		}

		JoinProtectionManager._recentJoins.delete(guildId);
		await JoinProtectionManager._startRaid(recent, config);

		return true;
	}

	/**
	 * Starts raid mode, logs it, optionally locks the server down, and applies the
	 * raid action to every member in the burst.
	 *
	 * @param burst The joins that reached the threshold.
	 * @param config The guild configuration.
	 * @returns A promise that resolves once the burst is handled.
	 */
	private static async _startRaid(
		burst: readonly RecentJoin[],
		config: GuildConfig
	): Promise<void> {
		const settings = config.data.join_protection;
		const guildId = config.id;
		const endsAt = Date.now() + settings.raid_mode_duration_ms;
		const raid: RaidMode = { endsAt, memberCount: burst.length };
		const startingChannelId =
			config.data.logging.join_protection.webhooks[0]?.channel_id ??
			config.data.lockdown.lockdown_channels[0];
		const isLockdown = settings.raid_lockdown && Boolean(startingChannelId);
		const variables = {
			join_action: ACTION_LABELS[settings.raid_action],
			raid_join_count: burst.length,
			raid_window_seconds: Math.round(settings.raid_join_window_ms / 1_000),
			raid_ends_timestamp: Math.floor(endsAt / 1_000),
			raid_is_lockdown: isLockdown
		};

		JoinProtectionManager._raids.set(guildId, raid);

		setTimeout(() => {
			if (JoinProtectionManager._raids.get(guildId) !== raid) return;

			JoinProtectionManager._raids.delete(guildId);
			void sendLog({
				config,
				category: "join_protection",
				key: "logging.raid_ended",
				variables: { ...variables, raid_member_count: raid.memberCount }
			});
		}, settings.raid_mode_duration_ms).unref();

		await sendLog({
			config,
			category: "join_protection",
			key: "logging.raid_detected",
			variables
		});

		if (isLockdown)
			await Lockdown.startAutomatic(
				guildId,
				startingChannelId!,
				"Raid detected.",
				new Date(endsAt)
			).catch((error: unknown) => {
				captureError(error, "Could not start a lockdown for a raid.", {
					guild_id: guildId
				});
			});

		for (const join of burst)
			await JoinProtectionManager._applyRaidAction(join.member, config);
	}

	/**
	 * Applies the raid action to one member.
	 *
	 * @param member The member who joined during the raid.
	 * @param config The guild configuration.
	 * @returns A promise that resolves once the action is applied.
	 */
	private static _applyRaidAction(member: Member, config: GuildConfig): Promise<void> {
		const settings = config.data.join_protection;

		RiskManager.joinCaught(member, "raid");

		return JoinProtectionManager._applyAction(
			member,
			settings.raid_action,
			settings.raid_roles,
			RAID_REASON,
			config
		);
	}

	/**
	 * Finds the first screening rule a member fails.
	 *
	 * @param member The member who joined.
	 * @param config The guild's configuration.
	 * @returns Why the member failed, or null when the member passed.
	 */
	private static _screeningFailure(member: Member, config: GuildConfig): string | null {
		const settings = config.data.join_protection;
		const { user } = member;
		const minimumAge = settings.minimum_account_age_ms;

		if (minimumAge !== null && Date.now() - user.createdTimestamp < minimumAge)
			return `The account is younger than ${ms(minimumAge, { long: true })}.`;

		if (settings.require_avatar && !user.avatar) return "The account has no profile picture.";

		const patterns = JoinProtectionManager._compiledPatterns(config);
		const names = [user.username, user.globalName].filter(name => name !== null);

		const isBlocked =
			patterns !== null &&
			names.some(name => matchesPatternThroughDisguises(name, patterns, settings));

		if (isBlocked) return "The account's name matches a blocked pattern.";

		return null;
	}

	/**
	 * Applies a join protection action to a member.
	 *
	 * @param member The member to act on.
	 * @param action What happens to the member.
	 * @param roleIds The roles given when the action adds roles.
	 * @param reason The reason recorded with the action.
	 * @param config The guild configuration.
	 * @returns A promise that resolves once the action is applied or has failed.
	 */
	private static async _applyAction(
		member: Member,
		action: JoinProtectionAction,
		roleIds: readonly Snowflake[],
		reason: string,
		config: GuildConfig
	): Promise<void> {
		try {
			switch (action) {
				case "None":
					return;
				case "AddRoles":
					for (const roleId of roleIds)
						await client.addGuildMemberRole(member.guildId, member.id, roleId, {
							reason
						});
					return;
				case "Kick":
				case "Ban":
					await AutomaticInfractions.issueAutomaticInfraction({
						target: member,
						action:
							action === "Kick" ? InfractionAction.Kick : InfractionAction.Ban,
						reason,
						expiresAt: null,
						config,
						actor: { type: AuditActorType.JoinProtection }
					});
					return;
			}
		} catch (error) {
			captureError(error, "Could not apply a join protection action.", {
				guild_id: member.guildId,
				target_id: member.id,
				action
			});
		}
	}

	/**
	 * Checks whether an action removes the member from the guild.
	 *
	 * @param action The action applied.
	 * @returns Whether the member was kicked or banned.
	 */
	private static _isRemoval(action: JoinProtectionAction): boolean {
		return action === "Kick" || action === "Ban";
	}

	/**
	 * Compiles the blocked-username patterns once per configuration.
	 *
	 * @param config The guild's configuration, whose dictionaries hold the patterns.
	 * @returns The compiled patterns, or null when there are none.
	 */
	private static _compiledPatterns(config: GuildConfig): CompiledRegexSet | null {
		// Settings and dictionaries load together, so the settings are a key for both.
		const settings = config.data.join_protection;
		if (JoinProtectionManager._patterns.has(settings))
			return JoinProtectionManager._patterns.get(settings)!;

		const { entries } = readDictionaries(
			config.data.dictionaries,
			settings.blocked_username_pattern_dictionaries,
			"Patterns"
		);
		const patterns = entries.length
			? compileRegexSet(entries, { caseInsensitive: true })
			: null;

		JoinProtectionManager._patterns.set(settings, patterns);
		return patterns;
	}
}
