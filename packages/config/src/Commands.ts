/** A feature that some built-in commands only work with. */
export type CommandFeature = "ban_requests" | "message_reports" | "quick_actions";

/** Where in Discord a menu command is: on messages, or on members. */
export type CommandMenu = "message" | "user";

/** One built-in Repaint command's reserved names, and when it's on. */
export interface BuiltInCommandDefinition {
	/** The command's canonical name. */
	name: string;

	/** The built-in message aliases reserved for the command. */
	aliases: readonly string[];

	/** Whether servers have to turn the command on before they can use it. */
	isOffByDefault?: boolean;

	/** The feature that has to be on for the command to exist. */
	feature?: CommandFeature;

	/** Whose right-click menu the command is in. Commands that are typed have none. */
	menu?: CommandMenu;
}

/**
 * Canonical names and default aliases reserved by Repaint's built-in commands.
 *
 * @remarks Command loading validates this registry against the command classes so dashboard
 * validation cannot silently drift from the runtime command surface.
 */
export const BuiltInCommandDefinitions: readonly BuiltInCommandDefinition[] = [
	{ name: "ban", aliases: ["b", "banish"], isOffByDefault: true },
	{
		name: "clear-infractions",
		aliases: ["clear-cases", "clear-warns", "ci"],
		isOffByDefault: true
	},
	{ name: "clear-reports", aliases: [], feature: "message_reports" },
	{ name: "clear-ban-requests", aliases: [], feature: "ban_requests" },
	{
		name: "delete-infraction",
		aliases: [
			"delete-case",
			"remove-infraction",
			"remove-case",
			"del-infraction",
			"del-case",
			"di"
		],
		isOffByDefault: true
	},
	{ name: "evidence", aliases: ["proof"], isOffByDefault: true },
	{ name: "help", aliases: [] },
	{ name: "highlights", aliases: [] },
	{
		name: "inspect-infraction",
		aliases: [
			"infraction",
			"case",
			"inspect-case",
			"view-infraction",
			"infraction-info",
			"ii"
		],
		isOffByDefault: true
	},
	{ name: "kick", aliases: ["k", "boot"], isOffByDefault: true },
	{
		name: "list-infractions",
		aliases: ["list-warnings", "infractions", "warnings", "warns", "cases", "case-history"],
		isOffByDefault: true
	},
	{ name: "mute", aliases: ["timeout", "t"], isOffByDefault: true },
	{ name: "ping", aliases: [] },
	{ name: "purge", aliases: [] },
	{ name: "quick", aliases: [], feature: "quick_actions" },
	{ name: "Report Message", aliases: [], feature: "message_reports", menu: "message" },
	{ name: "reports", aliases: [], feature: "message_reports" },
	{ name: "request", aliases: [], feature: "ban_requests" },
	{ name: "search-messages", aliases: ["search", "find-messages"] },
	{ name: "unban", aliases: ["ub", "unbanish"], isOffByDefault: true },
	{ name: "unmute", aliases: ["untimeout", "um", "ut"], isOffByDefault: true },
	{
		name: "update-infraction-expiration",
		aliases: [
			"infraction-expiration",
			"update-case-expiration",
			"case-expiration",
			"expiration",
			"update-expiration",
			"ue"
		],
		isOffByDefault: true
	},
	{
		name: "update-infraction-reason",
		aliases: ["infraction-reason", "update-case-reason", "case-reason", "reason", "ur"],
		isOffByDefault: true
	},
	{ name: "warn", aliases: ["w"], isOffByDefault: true },
	{ name: "massban", aliases: [], isOffByDefault: true },
	{ name: "masskick", aliases: [], isOffByDefault: true },
	{ name: "massmute", aliases: [], isOffByDefault: true },
	{ name: "masswarn", aliases: [], isOffByDefault: true },
	{ name: "massunban", aliases: [], isOffByDefault: true },
	{ name: "massunmute", aliases: [], isOffByDefault: true },
	{ name: "slowmode", aliases: ["sm"] },
	{ name: "lock", aliases: [] },
	{ name: "unlock", aliases: [] },
	{ name: "lockdown", aliases: [] },
	{ name: "note", aliases: ["notes"] },
	{ name: "nickname", aliases: ["nick"] },
	{ name: "avatar", aliases: ["av"] },
	{ name: "userinfo", aliases: ["whois", "ui"] },
	{
		name: "Punish Author",
		aliases: [],
		isOffByDefault: true,
		menu: "message"
	},
	{
		name: "Purge From Here",
		aliases: [],
		isOffByDefault: true,
		menu: "message"
	},
	{
		name: "Purge User From Here",
		aliases: [],
		isOffByDefault: true,
		menu: "message"
	},
	{
		name: "Add as Evidence",
		aliases: [],
		isOffByDefault: true,
		menu: "message"
	},
	{
		name: "Punish",
		aliases: [],
		isOffByDefault: true,
		menu: "user"
	},
	{
		name: "View Infractions",
		aliases: [],
		isOffByDefault: true,
		menu: "user"
	},
	{
		name: "User Info",
		aliases: [],
		isOffByDefault: true,
		menu: "user"
	},
	{ name: "Add Note", aliases: [], isOffByDefault: true, menu: "user" },
	{
		name: "Request Ban",
		aliases: [],
		isOffByDefault: true,
		feature: "ban_requests",
		menu: "user"
	}
];

const DefinitionsByName = new Map(
	BuiltInCommandDefinitions.map(definition => [definition.name, definition])
);

/**
 * Gets whose right-click menu a command is in.
 *
 * @param name The command's canonical name.
 * @returns The menu, or null for a command that's typed.
 */
export function commandMenu(name: string): CommandMenu | null {
	return DefinitionsByName.get(name)?.menu ?? null;
}

/** The settings that decide which built-in commands are on. */
export interface CommandSwitches {
	readonly commands: {
		readonly overrides: Readonly<Record<string, { readonly enabled?: boolean }>>;
	};
	readonly ban_requests: { readonly enabled: boolean };
	readonly message_reports: { readonly enabled: boolean };
	readonly quick_actions: {
		readonly mutes: { readonly enabled: boolean };
		readonly purges: { readonly enabled: boolean };
	};
}

/**
 * Checks whether a feature that commands depend on is on.
 *
 * @param feature The feature.
 * @param config The server's settings.
 * @returns Whether it's on.
 */
export function isCommandFeatureEnabled(feature: CommandFeature, config: CommandSwitches): boolean {
	if (feature === "quick_actions")
		return config.quick_actions.mutes.enabled || config.quick_actions.purges.enabled;

	return config[feature].enabled;
}

/**
 * Checks whether a command is on in a server, and so registered there.
 *
 * @param name The command's canonical name.
 * @param config The server's settings.
 * @returns Whether it's on.
 */
export function isCommandEnabled(name: string, config: CommandSwitches): boolean {
	const definition = DefinitionsByName.get(name);
	if (definition?.feature && !isCommandFeatureEnabled(definition.feature, config)) return false;

	return config.commands.overrides[name]?.enabled ?? !definition?.isOffByDefault;
}
