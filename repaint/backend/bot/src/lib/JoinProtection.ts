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
import { RiskManager } from "@lib/detection/managers/RiskManager.js";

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
 * Screens new members as they join.
 */
export class JoinProtectionManager {
	/**
	 * Compiled blocked-username patterns, kept for as long as the configuration that owns them.
	 */
	private static readonly _patterns = new WeakMap<
		JoinProtectionSettings,
		CompiledRegexSet | null
	>();

	/**
	 * Screens a member who just joined.
	 *
	 * @param member The member who joined.
	 * @param config The member's guild configuration.
	 * @returns Whether the member was kicked or banned, so later join handling can be skipped.
	 */
	public static async handleJoin(member: Member, config: GuildConfig): Promise<boolean> {
		const settings = config.data.join_protection;

		if (member.user.bot) return false;

		if (!settings.screen_joins) return false;

		const reason = JoinProtectionManager._screeningFailure(member, config);
		if (!reason) return false;

		RiskManager.joinCaught(member);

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
