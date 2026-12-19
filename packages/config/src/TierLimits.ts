import type { RawGuildConfig } from "./Schema.js";
import {
	TIER_LIMITS,
	tierAbove,
	tierLimit,
	tierName,
	type TierId,
	type TierLimitKey
} from "./Tiers.js";

/**
 * A config value a tier limit applies to, with the path the dashboard highlights.
 */
interface LimitedValue {
	/**
	 * The path of the list or setting the value belongs to.
	 */
	readonly path: readonly (string | number)[];

	/**
	 * The value compared with the limit: a list's length or a setting's number.
	 */
	readonly value: number;

	/**
	 * Identifies the same value in another version of the config, such as a table's name.
	 */
	readonly id: string;
}

/**
 * Reads the values a config limit or setting limit applies to.
 */
type LimitReader = (config: RawGuildConfig) => readonly LimitedValue[];

/**
 * How to read each limit that is checked when a config is saved.
 */
const SAVED_LIMIT_READERS: Partial<Record<TierLimitKey, LimitReader>> = {
	automod_rules: config => [
		{ path: ["automod", "rules"], value: config.automod.rules.length, id: "" }
	],
	automod_name_rules: config => [
		{ path: ["automod", "name_rules"], value: config.automod.name_rules.length, id: "" }
	],
	automod_messages: config => [
		{ path: ["automod", "messages"], value: config.automod.messages.length, id: "" }
	],
	detection_flows: config => [
		{ path: ["detection", "flows"], value: config.detection.flows.length, id: "" }
	],
	plugin_apps: config => [
		{
			path: ["detection", "plugins", "apps"],
			value: config.detection.plugins.apps.length,
			id: ""
		}
	],
	custom_signals: config => [
		{
			path: ["detection", "content_analysis", "custom_signals"],
			value: config.detection.content_analysis.custom_signals.length,
			id: ""
		}
	],
	custom_commands: config => [
		{ path: ["commands", "custom"], value: config.commands.custom.length, id: "" }
	],
	custom_command_tables: config => [
		{ path: ["commands", "tables"], value: config.commands.tables.length, id: "" }
	],
	custom_command_table_entries: config =>
		config.commands.tables.map((table, index) => ({
			path: ["commands", "tables", index, "entries"],
			value: table.entries.length,
			id: table.name
		})),
	quick_actions_per_member: config => [
		{
			path: ["quick_actions", "max_actions_per_user"],
			value: config.quick_actions.max_actions_per_user,
			id: ""
		}
	],
	highlight_patterns: config => [
		{ path: ["highlights", "max_patterns"], value: config.highlights.max_patterns, id: "" }
	],
	transcript_retention_days: config => [
		{
			path: ["transcripts", "retention_days"],
			value: config.transcripts.retention_days ?? Infinity,
			id: ""
		}
	]
};

/**
 * A config value that goes over its tier's limit.
 */
export interface TierLimitIssue {
	/**
	 * The limit that was exceeded.
	 */
	readonly key: TierLimitKey;

	/**
	 * The path of the list or setting over the limit.
	 */
	readonly path: string[];

	/**
	 * Explains the limit to the person saving.
	 */
	readonly message: string;
}

/**
 * Finds config values that go over the tier's limits.
 *
 * A value over its limit is only an issue when it's also higher than in the saved config. A server
 * over a limit after a downgrade can still save other changes and remove items, but can't add any.
 *
 * @param next The config being saved.
 * @param tier The server's tier.
 * @param current The saved config, when there is one.
 * @returns The values over their limits.
 */
export function checkTierLimits(
	next: RawGuildConfig,
	tier: TierId,
	current?: RawGuildConfig
): TierLimitIssue[] {
	const issues: TierLimitIssue[] = [];

	for (const [key, read] of Object.entries(SAVED_LIMIT_READERS) as [
		TierLimitKey,
		LimitReader
	][]) {
		const limit = tierLimit(key, tier);
		const previous = new Map(
			current ? read(current).map(entry => [entry.id, entry.value]) : []
		);

		for (const entry of read(next)) {
			if (entry.value <= limit || entry.value <= (previous.get(entry.id) ?? 0)) continue;

			issues.push({
				key,
				path: entry.path.map(String),
				message: limitMessage(key, tier)
			});
		}
	}

	return issues;
}

/**
 * Explains a limit, naming the tier that raises it.
 *
 * @param key The limit.
 * @param tier The server's tier.
 * @returns The message, such as "Your plan allows 25 rules. Palette allows 50."
 */
export function limitMessage(key: TierLimitKey, tier: TierId): string {
	const definition = TIER_LIMITS[key];
	const limit = tierLimit(key, tier);
	const higher = tierAbove(key, limit);
	const allowance = `Your plan allows ${limit} ${definition.unit}.`;
	const higherLimit = higher === null ? null : tierLimit(key, higher);

	if (higher === null || higherLimit === null) return allowance;

	return Number.isFinite(higherLimit)
		? `${allowance} ${tierName(higher)} allows ${higherLimit}.`
		: `${allowance} ${tierName(higher)} has no limit.`;
}
