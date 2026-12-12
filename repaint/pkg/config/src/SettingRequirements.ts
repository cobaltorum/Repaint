import type { RawGuildConfig } from "./Schema.js";

/**
 * The Discord permissions settings can make Repaint use, by their names in Discord.
 */
export type SettingPermission =
	| "Ban Members"
	| "Kick Members"
	| "Timeout Members"
	| "Manage Messages"
	| "Manage Nicknames"
	| "Manage Roles"
	| "View Audit Log";

/**
 * One thing whoever saves a setting must be able to do themselves.
 */
export type SettingNeed =
	/** Holding a server-wide permission. */
	| { readonly type: "permission"; readonly permission: SettingPermission }
	/** Giving or taking this role. */
	| { readonly type: "role"; readonly roleId: string }
	/** Taking any role at all, as replacing a member's roles does. */
	| { readonly type: "any_role" };

/**
 * Something a setting makes Repaint do, and what doing it takes.
 */
export interface SettingRequirement {
	/**
	 * Identifies the setting as it is now, so changing anything about it gives another key.
	 */
	readonly key: string;

	/**
	 * What to call the setting, such as `automod rule "Spam"`.
	 */
	readonly setting: string;

	/**
	 * What saving it takes.
	 */
	readonly need: SettingNeed;
}

/**
 * The permission each punishment needs. A warning is only Repaint's own record.
 */
const PUNISHMENT_PERMISSIONS: Readonly<Record<string, SettingPermission | null>> = {
	Warn: null,
	Mute: "Timeout Members",
	Unmute: "Timeout Members",
	Kick: "Kick Members",
	Ban: "Ban Members",
	Unban: "Ban Members"
};

/**
 * Lists what a server's settings in force make Repaint do. Something switched off needs nothing, so
 * turning a setting off never takes a permission, and turning it on counts as a change.
 *
 * @param config The server's settings.
 * @returns What each setting needs, keyed by the setting as it is now.
 */
export function getSettingRequirements(config: RawGuildConfig): SettingRequirement[] {
	const requirements = new Map<string, SettingRequirement>();
	const add = (
		id: string,
		setting: string,
		value: unknown,
		needs: readonly SettingNeed[] = findNeedsWithin(value)
	): void => {
		const state = `${id}:${serializeStably(value)}`;

		for (const need of needs) {
			const key = `${state}:${serializeStably(need)}`;
			requirements.set(key, { key, setting, need });
		}
	};

	const { automod, infractions, join_protection: joins } = config;

	if (automod.enabled) {
		for (const rule of automod.rules)
			if (rule.enabled) add(`automod:${rule.id}`, `automod rule "${rule.name}"`, rule);

		for (const rule of automod.native_rules)
			if (rule.enabled)
				add(`native:${rule.rule_id}`, `native AutoMod rule "${rule.name}"`, rule);

		for (const rule of automod.name_rules)
			if (rule.enabled) add(`name-rule:${rule.id}`, `name rule "${rule.name}"`, rule);

		if (automod.dehoist_names)
			add("dehoist", "removing leading symbols from names", true, [
				permission("Manage Nicknames")
			]);
	}

	infractions.thresholds.forEach((threshold, index) =>
		add(
			`threshold:${index}`,
			"an infraction threshold",
			threshold,
			findPunishmentNeeds(threshold.punishment_action)
		)
	);

	for (const [punishment, actions] of Object.entries(infractions.actions))
		add(
			`infraction-actions:${punishment}`,
			`the actions after a ${punishment.toLowerCase()}`,
			actions
		);

	for (const command of config.commands.custom)
		if (command.enabled)
			add(`command:${command.name}`, `the /${command.name} command`, command);

	if (joins.screen_joins)
		add(
			"join-screening",
			"join screening",
			[joins.screening_action, joins.screening_roles],
			findJoinActionNeeds(joins.screening_action, joins.screening_roles)
		);

	if (joins.detect_raids) {
		const raidNeeds = findJoinActionNeeds(joins.raid_action, joins.raid_roles);

		// Locking down changes what roles may do in channels.
		if (joins.raid_lockdown) raidNeeds.push(permission("Manage Roles"));

		add(
			"raid",
			"raid protection",
			[joins.raid_action, joins.raid_roles, joins.raid_lockdown],
			raidNeeds
		);
	}

	if (
		config.message_reports.enabled &&
		config.message_reports.automation.delete_message_on_resolve
	)
		add("delete-on-resolve", "deleting messages when reports are resolved", true, [
			permission("Manage Messages")
		]);

	// These checks read what Discord shows only with a permission.
	const {
		banned_name: bannedName,
		linked_banned: linkedBanned,
		quick_return: quickReturn
	} = config.detection.risk_analysis;

	if (config.detection.enabled && bannedName.enabled)
		add("risk:banned_name", "comparing names with banned members'", bannedName, [
			permission("Ban Members")
		]);

	if (config.detection.enabled && linkedBanned.enabled)
		add("risk:linked_banned", "telling of accounts linked to banned ones", true, [
			permission("Ban Members")
		]);

	if (config.detection.enabled && quickReturn.enabled)
		add("risk:quick_return", "telling of quick returns", true, [
			permission("View Audit Log")
		]);

	if (config.detection.enabled)
		for (const flow of config.detection.flows)
			if (flow.enabled)
				add(`flow:${flow.id}`, `AI Auto Moderation flow "${flow.name}"`, flow.levels);

	if (config.ban_requests.enabled && config.ban_requests.automatically_timeout)
		add("ban-request-timeout", "timing out members under a ban request", true, [
			permission("Timeout Members")
		]);

	return [...requirements.values()];
}

/**
 * Gets what a save newly asks of whoever makes it: what the next settings need that the saved
 * ones didn't. A setting changed at all asks for everything it does again.
 *
 * @param current The saved settings.
 * @param next The settings being saved.
 * @returns The new requirements, in the order the settings are listed.
 */
export function findNewSettingRequirements(
	current: RawGuildConfig,
	next: RawGuildConfig
): SettingRequirement[] {
	const known = new Set(getSettingRequirements(current).map(requirement => requirement.key));
	return getSettingRequirements(next).filter(requirement => !known.has(requirement.key));
}

/**
 * Wraps a server-wide permission as a need.
 *
 * @param name The permission.
 * @returns The need.
 */
function permission(name: SettingPermission): SettingNeed {
	return { type: "permission", permission: name };
}

/**
 * Gets what giving a punishment needs.
 *
 * @param action The punishment.
 * @returns Its permission, or nothing for one that needs none.
 */
function findPunishmentNeeds(action: unknown): SettingNeed[] {
	const name = typeof action === "string" ? PUNISHMENT_PERMISSIONS[action] : null;
	return name ? [permission(name)] : [];
}

/**
 * Gets what giving or taking roles needs.
 *
 * @param roleIds The roles.
 * @returns One need for each role.
 */
function findRoleNeeds(roleIds: unknown): SettingNeed[] {
	if (!Array.isArray(roleIds)) return [];
	return roleIds.map(roleId => ({ type: "role", roleId: String(roleId) }));
}

/**
 * Gets what a join protection action needs.
 *
 * @param action What happens to the member.
 * @param roleIds The roles given, when the action adds roles.
 * @returns What the action needs.
 */
function findJoinActionNeeds(action: string, roleIds: unknown): SettingNeed[] {
	return action === "AddRoles" ? findRoleNeeds(roleIds) : findPunishmentNeeds(action);
}

/**
 * Gets what one action or custom command step needs by itself. Automod rules, infraction actions,
 * and custom commands name their actions alike.
 *
 * @param action The action.
 * @returns What it needs.
 */
function findActionNeeds(action: Readonly<Record<string, unknown>>): SettingNeed[] {
	switch (action.type) {
		case "AddRoles":
		case "RemoveRoles":
			return findRoleNeeds(action.roles);
		case "SetRoles":
			return [{ type: "any_role" }];
		case "CreateInfractions": {
			const needs: SettingNeed[] = [];

			if (action.mute) needs.push(permission("Timeout Members"));
			if (action.kick) needs.push(permission("Kick Members"));
			if (action.ban) needs.push(permission("Ban Members"));

			return needs;
		}
		case "Punish":
			return findPunishmentNeeds(action.action);
		case "Timeout":
		case "UpdateInfraction":
			return [permission("Timeout Members")];
		// Undoing lifts a timeout or a ban, whichever the infraction turns out to be.
		case "DeleteInfraction":
			return action.undo === false
				? []
				: [permission("Timeout Members"), permission("Ban Members")];
		case "Infraction":
			return findPunishmentNeeds(action.action);
		case "Delete":
		case "DeleteContent":
		case "ManageMessage":
			return [permission("Manage Messages")];
		case "Rename":
		case "SetNickname":
			return [permission("Manage Nicknames")];
		default:
			return [];
	}
}

/**
 * Gathers what every action inside a value needs, however deeply steps nest.
 *
 * @param value A setting, or part of one.
 * @returns What its actions need.
 */
function findNeedsWithin(value: unknown): SettingNeed[] {
	if (Array.isArray(value)) return value.flatMap(findNeedsWithin);
	if (typeof value !== "object" || value === null) return [];

	const fields = value as Readonly<Record<string, unknown>>;
	return [...findActionNeeds(fields), ...Object.values(fields).flatMap(findNeedsWithin)];
}

/**
 * Serializes a value the same way however its keys are ordered.
 *
 * @param value The value.
 * @returns Its serialized form.
 */
function serializeStably(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map(serializeStably).join(",")}]`;
	if (typeof value !== "object" || value === null) return JSON.stringify(value) ?? "null";

	const entries = Object.entries(value)
		.filter(([, entry]) => entry !== undefined)
		.sort(([left], [right]) => (left < right ? -1 : 1))
		.map(([key, entry]) => `${JSON.stringify(key)}:${serializeStably(entry)}`);

	return `{${entries.join(",")}}`;
}
