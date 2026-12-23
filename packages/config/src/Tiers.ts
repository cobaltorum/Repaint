/**
 * The tiers a server can be on, from lowest to highest. A tier's ID is its index.
 */
export const TIERS = [
	{ id: 0, name: "Swatch" },
	{ id: 1, name: "Paintbrush" }
] as const;

/**
 * A tier's ID.
 */
export type TierId = (typeof TIERS)[number]["id"];

/**
 * The lowest tier, which every server is on without a grant.
 */
export const FREE_TIER: TierId = 0;

/**
 * One gigabyte, in bytes.
 */
const GB = 1_024 ** 3;

/**
 * One megabyte, in bytes.
 */
const MB = 1_024 ** 2;

/**
 * How a limit is enforced.
 *
 * - `config` caps how many items a config list holds. Extra items after a downgrade are paused.
 * - `setting` caps a number setting. The bot uses the cap when the saved value is higher.
 * - `record` caps how many open rows a server has. New rows wait until the count drops.
 * - `retention` caps how long stored data is kept, in days.
 * - `storage` caps how many bytes a server stores.
 * - `budget` caps how much of a paid service a server uses in a period.
 */
export type TierLimitKind = "config" | "setting" | "record" | "retention" | "storage" | "budget";

/**
 * One limit's definition.
 */
export interface TierLimitDefinition {
	/**
	 * How the limit is enforced.
	 */
	readonly kind: TierLimitKind;

	/**
	 * The name shown in the dashboard.
	 */
	readonly label: string;

	/**
	 * The unit shown after the value, such as "rules" or "days".
	 */
	readonly unit: string;

	/**
	 * The limit on each tier, indexed by tier ID. Adding a tier makes every limit without a value
	 * for it a type error.
	 */
	readonly values: { readonly [Tier in TierId]: number };
}

/**
 * Defines a limit, checking that it has one value per tier.
 *
 * @param definition The limit's definition.
 * @returns The same definition.
 */
function defineLimit<const Definition extends TierLimitDefinition>(
	definition: Definition
): Definition {
	return definition;
}

/**
 * Every tier limit. Adding a limit for a new feature takes one entry here.
 */
export const TIER_LIMITS = {
	automod_rules: defineLimit({
		kind: "config",
		label: "Automod rules",
		unit: "rules",
		values: [25, 40]
	}),
	automod_name_rules: defineLimit({
		kind: "config",
		label: "Automod name rules",
		unit: "name rules",
		values: [5, 10]
	}),
	automod_messages: defineLimit({
		kind: "config",
		label: "Automod messages",
		unit: "messages",
		values: [50, 100]
	}),
	custom_commands: defineLimit({
		kind: "config",
		label: "Custom commands",
		unit: "commands",
		values: [20, 30]
	}),
	custom_command_tables: defineLimit({
		kind: "config",
		label: "Custom command tables",
		unit: "tables",
		values: [5, 10]
	}),
	custom_command_table_entries: defineLimit({
		kind: "config",
		label: "Entries per table",
		unit: "entries",
		values: [100, 250]
	}),
	open_message_reports: defineLimit({
		kind: "record",
		label: "Open message reports",
		unit: "reports",
		values: [20, 40]
	}),
	account_fingerprints: defineLimit({
		kind: "record",
		label: "Account fingerprints",
		unit: "members",
		values: [100_000, 250_000]
	}),
	account_links: defineLimit({
		kind: "record",
		label: "Linked accounts",
		unit: "links",
		values: [1_000, 2_500]
	}),
	pending_ban_requests: defineLimit({
		kind: "record",
		label: "Pending ban requests",
		unit: "requests",
		values: [25, 50]
	}),
	api_requests_per_minute: defineLimit({
		kind: "setting",
		label: "API requests per minute",
		unit: "requests",
		values: [60, 120]
	}),
	quick_actions_per_member: defineLimit({
		kind: "setting",
		label: "Quick actions per member",
		unit: "of each type",
		values: [10, 20]
	}),
	highlight_patterns: defineLimit({
		kind: "setting",
		label: "Highlights per member",
		unit: "highlights",
		values: [15, 50]
	}),
	transcript_retention_days: defineLimit({
		kind: "setting",
		label: "Transcript retention",
		unit: "days",
		values: [14, 30]
	}),
	audit_log_retention_days: defineLimit({
		kind: "retention",
		label: "Audit log retention",
		unit: "days",
		values: [30, 60]
	}),
	error_log_retention_days: defineLimit({
		kind: "retention",
		label: "Error log retention",
		unit: "days",
		values: [14, 30]
	}),
	live_events: defineLimit({
		kind: "retention",
		label: "Live feed",
		unit: "signals",
		values: [2_000, 3_000]
	}),
	live_second_minutes: defineLimit({
		kind: "retention",
		label: "Live per-second history",
		unit: "minutes",
		values: [30, 45]
	}),
	live_minute_hours: defineLimit({
		kind: "retention",
		label: "Live per-minute history",
		unit: "hours",
		values: [24, 36]
	}),
	message_age_days: defineLimit({
		kind: "retention",
		label: "Cached message age",
		unit: "days",
		values: [7, 14]
	}),
	message_storage_bytes: defineLimit({
		kind: "storage",
		label: "Cached messages",
		unit: "bytes",
		values: [1 * GB, 2 * GB]
	}),
	transcript_storage_bytes: defineLimit({
		kind: "storage",
		label: "Transcripts",
		unit: "bytes",
		values: [1 * GB, 2 * GB]
	}),
	media_storage_bytes: defineLimit({
		kind: "storage",
		label: "Transcript media",
		unit: "bytes",
		values: [1 * GB, 4 * GB]
	}),
	media_file_bytes: defineLimit({
		kind: "storage",
		label: "Largest saved file",
		unit: "bytes",
		values: [50 * MB, 100 * MB]
	}),
	detection_storage_bytes: defineLimit({
		kind: "storage",
		label: "AI Auto Moderation data",
		unit: "bytes",
		values: [256 * MB, 512 * MB]
	}),
	jev_scans_per_minute: defineLimit({
		kind: "budget",
		label: "AI scans per minute",
		unit: "scans",
		values: [30, 30]
	}),
	jev_scans_per_day: defineLimit({
		kind: "budget",
		label: "AI scans per day",
		unit: "scans",
		values: [5_000, 5_000]
	}),
	// Jev bills input tokens ($0.042 a million, text and images alike), so this holds a server under
	// $0.50 a month on either plan, whatever its scan settings. The daily scans above still cap bursts.
	jev_tokens_per_month: defineLimit({
		kind: "budget",
		label: "AI tokens per month",
		unit: "tokens",
		values: [11_000_000, 11_000_000]
	}),
	custom_signals: defineLimit({
		kind: "config",
		label: "Custom signals",
		unit: "signals",
		values: [10, 15]
	}),
	plugin_apps: defineLimit({
		kind: "config",
		label: "Plugin apps",
		unit: "apps",
		values: [3, 5]
	}),
	detection_flows: defineLimit({
		kind: "config",
		label: "Detection flows",
		unit: "flows",
		values: [5, 8]
	}),
	open_cases: defineLimit({
		kind: "record",
		label: "Open cases",
		unit: "cases",
		values: [50, 100]
	}),
	case_age_days: defineLimit({
		kind: "retention",
		label: "Open case age",
		unit: "days",
		values: [14, 30]
	}),
	signal_retention_days: defineLimit({
		kind: "retention",
		label: "Signal retention",
		unit: "days",
		values: [14, 21]
	})
} as const;

/**
 * A limit's key.
 */
export type TierLimitKey = keyof typeof TIER_LIMITS;

/**
 * The stores whose size counts toward a storage quota.
 */
export const STORAGE_KINDS = ["messages", "transcripts", "media", "detection"] as const;

/**
 * A store whose size counts toward a storage quota.
 */
export type StorageKind = (typeof STORAGE_KINDS)[number];

/**
 * The quota limit of each store.
 */
export const STORAGE_QUOTA_LIMITS: Readonly<Record<StorageKind, TierLimitKey>> = {
	messages: "message_storage_bytes",
	transcripts: "transcript_storage_bytes",
	media: "media_storage_bytes",
	detection: "detection_storage_bytes"
};

/**
 * The longest any tier may keep cached messages, per Discord's rules on storing message content.
 */
export const MAX_MESSAGE_AGE_DAYS = 14;

/**
 * The longest any tier keeps a signal's content once no open case holds it, matching the limit on
 * cached messages.
 */
export const MAX_EVIDENCE_CONTENT_DAYS = 14;

/**
 * Gets a limit's value on a tier.
 *
 * @param key The limit.
 * @param tier The tier.
 * @returns The limit's value, or Infinity when the tier sets no limit.
 */
export function tierLimit(key: TierLimitKey, tier: TierId): number {
	return TIER_LIMITS[key].values[tier];
}

/**
 * A server's value for every limit.
 */
export type ServerLimits = Readonly<Record<TierLimitKey, number>>;

/**
 * Checks whether a string is a limit's key.
 *
 * @param key The string.
 * @returns Whether it names a limit.
 */
export function isTierLimitKey(key: string): key is TierLimitKey {
	return Object.hasOwn(TIER_LIMITS, key);
}

/**
 * Works out a server's limits: each is the highest of its tier's value and the server's active
 * overrides for it. Overrides with unknown keys are ignored.
 *
 * @param tier The server's tier.
 * @param overrides The server's active overrides.
 * @returns The server's value for every limit.
 */
export function resolveLimits(
	tier: TierId,
	overrides: readonly { readonly key: string; readonly value: number }[] = []
): ServerLimits {
	const limits = Object.fromEntries(
		Object.keys(TIER_LIMITS).map(key => [key, tierLimit(key as TierLimitKey, tier)])
	) as Record<TierLimitKey, number>;

	for (const { key, value } of overrides)
		if (isTierLimitKey(key)) limits[key] = Math.max(limits[key], value);

	return limits;
}

/**
 * Gets a limit's highest value across every tier.
 *
 * @param key The limit.
 * @returns The highest value.
 */
export function maximumTierLimit(key: TierLimitKey): number {
	return Math.max(...Object.values(TIER_LIMITS[key].values));
}

/**
 * How many times the highest plan's value a developer may raise a limit the config schema checks.
 */
const LIMIT_CEILING_FACTOR = 10;

/**
 * Checks whether the config schema bounds a limit, which caps how far it can be raised.
 *
 * @param key The limit.
 * @returns Whether it has a ceiling.
 */
export function hasLimitCeiling(key: TierLimitKey): boolean {
	return TIER_LIMITS[key].kind === "config" || key === "highlight_patterns";
}

/**
 * Gets the most a limit the config schema checks may be raised to, on any server. It keeps configs
 * a bounded size; each server's own limit is checked when its config is saved.
 *
 * @param key The limit.
 * @returns The ceiling.
 */
export function limitCeiling(key: TierLimitKey): number {
	return maximumTierLimit(key) * LIMIT_CEILING_FACTOR;
}

/**
 * Gets the lowest tier whose limit is higher than a value.
 *
 * @param key The limit.
 * @param value The value the tier must exceed.
 * @returns The tier, or null when no tier allows more.
 */
export function tierAbove(key: TierLimitKey, value: number): TierId | null {
	return TIERS.find(tier => tierLimit(key, tier.id) > value)?.id ?? null;
}

/**
 * Gets a tier's name.
 *
 * @param tier The tier.
 * @returns The tier's name, such as "Paintbrush".
 */
export function tierName(tier: TierId): string {
	return TIERS[tier].name;
}

/**
 * Checks whether a number is a known tier ID.
 *
 * @param value The number to check.
 * @returns Whether it names a tier.
 */
export function isTierId(value: number): value is TierId {
	return TIERS.some(tier => tier.id === value);
}

/**
 * Finds a tier by its ID or name, ignoring case.
 *
 * @param value The ID or name, such as "1" or "paintbrush".
 * @returns The tier, or null when none matches.
 */
export function parseTier(value: string): TierId | null {
	const normalized = value.trim().toLowerCase();
	const tier = TIERS.find(
		entry => String(entry.id) === normalized || entry.name.toLowerCase() === normalized
	);

	return tier?.id ?? null;
}

/**
 * Formats a byte count for people, such as "1.5 GB".
 *
 * @param bytes The byte count.
 * @returns The formatted size.
 */
export function formatBytes(bytes: number): string {
	if (bytes >= GB) return `${roundSize(bytes / GB)} GB`;
	if (bytes >= MB) return `${roundSize(bytes / MB)} MB`;
	if (bytes >= 1_024) return `${roundSize(bytes / 1_024)} KB`;

	return `${bytes} B`;
}

/**
 * Rounds a size to one decimal place, dropping a trailing ".0".
 *
 * @param value The size.
 * @returns The rounded size as text.
 */
function roundSize(value: number): string {
	return (Math.round(value * 10) / 10).toString();
}
