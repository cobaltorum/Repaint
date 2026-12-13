/** Metadata used to reserve one built-in Repaint command's names. */
export interface BuiltInCommandDefinition {
	/** The command's canonical name. */
	name: string;

	/** The built-in message aliases reserved for the command. */
	aliases: readonly string[];
}

/**
 * Canonical names and default aliases reserved by Repaint's built-in commands.
 *
 * @remarks Command loading validates this registry against the command classes so dashboard
 * validation cannot silently drift from the runtime command surface.
 */
export const BuiltInCommandDefinitions: readonly BuiltInCommandDefinition[] = [
	{ name: "ban", aliases: ["b", "banish"] },
	{ name: "clear-infractions", aliases: ["clear-cases", "clear-warns", "ci"] },
	{ name: "clear-reports", aliases: [] },
	{ name: "clear-ban-requests", aliases: [] },
	{
		name: "delete-infraction",
		aliases: [
			"delete-case",
			"remove-infraction",
			"remove-case",
			"del-infraction",
			"del-case",
			"di"
		]
	},
	{ name: "evidence", aliases: ["proof"] },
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
		]
	},
	{ name: "kick", aliases: ["k", "boot"] },
	{
		name: "list-infractions",
		aliases: ["list-warnings", "infractions", "warnings", "warns", "cases", "case-history"]
	},
	{ name: "mute", aliases: ["timeout", "t"] },
	{ name: "ping", aliases: [] },
	{ name: "purge", aliases: [] },
	{ name: "quick", aliases: [] },
	{ name: "Report Message", aliases: [] },
	{ name: "reports", aliases: [] },
	{ name: "request", aliases: [] },
	{ name: "search-messages", aliases: ["search", "find-messages"] },
	{ name: "unban", aliases: ["ub", "unbanish"] },
	{ name: "unmute", aliases: ["untimeout", "um", "ut"] },
	{
		name: "update-infraction-expiration",
		aliases: [
			"infraction-expiration",
			"update-case-expiration",
			"case-expiration",
			"expiration",
			"update-expiration",
			"ue"
		]
	},
	{
		name: "update-infraction-reason",
		aliases: ["infraction-reason", "update-case-reason", "case-reason", "reason", "ur"]
	},
	{ name: "warn", aliases: ["w"] },
	{ name: "slowmode", aliases: ["sm"] },
	{ name: "lock", aliases: [] },
	{ name: "unlock", aliases: [] },
	{ name: "lockdown", aliases: [] },
	{ name: "note", aliases: ["notes"] },
	{ name: "nickname", aliases: ["nick"] },
	{ name: "avatar", aliases: ["av"] },
	{ name: "userinfo", aliases: ["whois", "ui"] }
];
