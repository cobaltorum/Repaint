import {
	BUILT_IN_COMMANDS,
	CUSTOM_SIGNAL_KIND_PREFIX,
	LIMIT_CEILINGS,
	RESPONSE_ACTIONS,
	TIERS,
	TIER_LIMITS,
	type COMMAND_MESSAGE_KINDS,
	type CustomCommandArgument,
	type CustomCommandStep,
	type Dictionary,
	type Guild,
	type LOCK_PERMISSIONS,
	type ModerationJoinProtection,
	type STORAGE_QUOTA_LIMITS
} from "./Generated.js";

export * from "./Generated.js";
export type * from "./Types.js";

export type CustomCommandArgumentType = CustomCommandArgument["type"];
export type CustomCommandStepType = CustomCommandStep["type"];
/** A message a custom command sends outside its steps, such as when it's on cooldown. */
export type CommandMessageKind = (typeof COMMAND_MESSAGE_KINDS)[number];

export type DictionaryType = Dictionary["type"];
export type JoinProtectionAction = ModerationJoinProtection["screening_action"];
export type LockPermission = (typeof LOCK_PERMISSIONS)[number];

/** One of the stores a plan limits the size of. */
export type StorageKind = keyof typeof STORAGE_QUOTA_LIMITS;

/** A command that comes with Repaint. */
export interface BuiltInCommand {
	readonly name: string;
	/** What else it can be called in messages, unless the server overrides it. */
	readonly aliases: readonly string[];
	/** Whether servers have to turn it on first. */
	readonly isOffByDefault?: boolean;
	/** Whether it punishes members or manages their infractions. */
	readonly isPunishment?: boolean;
	/** What has to be on for the command to exist. */
	readonly feature?: CommandFeature;
	/** Whose right-click menu it's in. */
	readonly menu?: "message" | "user";
}

/** A feature that some built-in commands only work with. */
export type CommandFeature = "ban_requests" | "message_reports" | "quick_actions";

const commands = new Map<string, BuiltInCommand>(
	BUILT_IN_COMMANDS.map(command => [command.name, command])
);

export function isCommandFeatureEnabled(
	feature: CommandFeature,
	settings: Pick<Guild, CommandFeature>
): boolean {
	if (feature === "quick_actions")
		return settings.quick_actions.mutes.enabled || settings.quick_actions.purges.enabled;

	return settings[feature].enabled;
}

/** Whether a built-in command is there, which its feature decides first. */
export function isCommandEnabled(
	name: string,
	settings: Pick<Guild, CommandFeature | "commands">
): boolean {
	const command = commands.get(name);
	if (command?.feature && !isCommandFeatureEnabled(command.feature, settings)) return false;

	return settings.commands.overrides[name]?.enabled ?? !command?.isOffByDefault;
}

/** A plan's ID. */
export type TierId = (typeof TIERS)[number]["id"];

/** Something plans allow different amounts of. */
export type TierLimitKey = keyof typeof TIER_LIMITS;

/** What one server is allowed. Infinity is no limit. */
export type ServerLimits = Readonly<Record<TierLimitKey, number>>;

export function isTierId(value: number): value is TierId {
	return TIERS.some(tier => tier.id === value);
}

export function isTierLimitKey(key: string): key is TierLimitKey {
	return Object.hasOwn(TIER_LIMITS, key);
}

export function tierLimit(key: TierLimitKey, tier: TierId): number {
	return TIER_LIMITS[key].values[tier];
}

/** A plan's limits. An ID that no longer exists counts as the free plan. */
export function resolveLimits(tier: number): Record<TierLimitKey, number> {
	const id = isTierId(tier) ? tier : TIERS[0].id;

	return Object.fromEntries(
		Object.keys(TIER_LIMITS).map(key => [key, tierLimit(key as TierLimitKey, id)])
	) as Record<TierLimitKey, number>;
}

/** The most an override can raise a limit to, since settings can't hold more. */
export function limitCeiling(key: TierLimitKey): number {
	return (LIMIT_CEILINGS as Partial<Record<TierLimitKey, number>>)[key] ?? Infinity;
}

/** Writes a size as people read it, such as 1.5 GB. */
export function formatBytes(bytes: number): string {
	for (const [unit, size] of [
		["GB", 1_024 ** 3],
		["MB", 1_024 ** 2],
		["KB", 1_024]
	] as const)
		if (bytes >= size) return `${Math.round((bytes / size) * 10) / 10} ${unit}`;

	return `${bytes} B`;
}

/** Something a button or menu option in a message can do. */
export interface ResponseAction {
	readonly id: string;
	readonly label: string;
	readonly description: string;
	/** What it works on, or null when it only needs whoever clicked. */
	readonly target: string | null;
	readonly targetDefaultsToClicker: boolean;
	readonly placements: readonly ("button" | "option")[];
	readonly group: string;
}

export function getResponseAction(id: string): ResponseAction | undefined {
	return RESPONSE_ACTIONS.find(action => action.id === id);
}

/** One of Risk Analysis's checks. */
export type RiskCheck = Exclude<
	keyof Guild["detection"]["risk_analysis"],
	"cooldown_minutes" | "peaks"
>;

/** The kind of a custom signal's results. */
export function customSignalKind(id: string): string {
	return CUSTOM_SIGNAL_KIND_PREFIX + id;
}

/** A setting that uses dictionaries. */
export interface DictionaryUse {
	/** Who uses them, such as `AutoMod rule "Spam"`. */
	readonly user: string;
	readonly ids: readonly string[];
}

/** Lists everything in the settings that can use dictionaries. */
export function getDictionaryUses(
	settings: Pick<Guild, "automod" | "join_protection" | "detection">
): DictionaryUse[] {
	const { automod, join_protection: join, detection } = settings;
	const bypass = detection.content_analysis.filter_bypass;

	return [
		...[
			{ label: "AutoMod rule", rules: automod.rules },
			{ label: "Name rule", rules: automod.name_rules }
		].flatMap(({ label, rules }) =>
			rules.flatMap(rule =>
				rule.triggers.map(trigger => ({
					user: `${label} "${rule.name}"`,
					ids:
						trigger.type === "Words"
							? trigger.word_dictionaries
							: trigger.type === "Regex"
								? trigger.pattern_dictionaries
								: trigger.type === "Links"
									? trigger.domain_dictionaries
									: []
				}))
			)
		),
		{ user: "Join protection", ids: join.blocked_username_pattern_dictionaries },
		{ user: "Filter bypass", ids: bypass.word_dictionaries },
		{ user: "Filter bypass", ids: bypass.pattern_dictionaries }
	];
}
