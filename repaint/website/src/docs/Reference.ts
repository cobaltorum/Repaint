import commands from "./reference/commands.json";
import { slugify } from "./Headings";

/*
 * What the bot's code says about its commands. The JSON is written by the bot's test
 * `tests/docs/Reference.test.ts`, which fails when it's out of date.
 */

/**
 * One argument of a command, or one of its subcommands with arguments inside.
 */
export interface CommandOption {
	readonly name: string;
	readonly description: string;
	/** Discord's number for its type. */
	readonly type: number;
	readonly required: boolean;
	readonly choices?: readonly string[];
	readonly options?: readonly CommandOption[];
}

/**
 * A built-in command.
 */
export interface BuiltInCommand {
	readonly name: string;
	readonly description: string;
	readonly aliases: readonly string[];
	readonly isOffByDefault: boolean;
	/** Whose right-click menu it's run from, or null for one that's typed. */
	readonly menu: "message" | "user" | null;
	readonly permissions: readonly string[];
	readonly slashUsage: readonly string[];
	readonly messageUsage: readonly string[];
	readonly options: readonly CommandOption[];
	readonly flags: readonly { readonly keys: readonly string[]; readonly takesValue: boolean }[];
	readonly examples: readonly string[];
}

export const COMMANDS = commands as unknown as readonly BuiltInCommand[];

/**
 * The commands by what they're for, as the dashboard groups them.
 */
export const COMMAND_GROUPS: readonly {
	readonly title: string;
	readonly commands: readonly string[];
}[] = [
	{ title: "Punishments", commands: ["warn", "mute", "unmute", "kick", "ban", "unban"] },
	{
		title: "Mass punishments",
		commands: ["masswarn", "massmute", "massunmute", "masskick", "massban", "massunban"]
	},
	{
		title: "Infractions",
		commands: [
			"list-infractions",
			"inspect-infraction",
			"update-infraction-reason",
			"update-infraction-expiration",
			"delete-infraction",
			"clear-infractions",
			"evidence",
			"note"
		]
	},
	{
		title: "Channels and messages",
		commands: ["purge", "search-messages", "slowmode", "lock", "unlock", "lockdown"]
	},
	{ title: "Members", commands: ["nickname", "userinfo", "avatar"] },
	{
		title: "Reports and requests",
		commands: [
			"Report Message",
			"reports",
			"clear-reports",
			"request",
			"clear-ban-requests",
			"quick"
		]
	},
	{
		title: "Right-click menus",
		commands: [
			"Punish Author",
			"Purge From Here",
			"Purge User From Here",
			"Add as Evidence",
			"Punish",
			"View Infractions",
			"User Info",
			"Add Note",
			"Request Ban"
		]
	},
	{ title: "Utility", commands: ["help", "highlights", "ping"] }
];

/**
 * What's worth knowing about a command beyond what its code says: how it behaves, and the guide
 * that covers it. Message usage is given where the bot's own line reads wrong.
 */
export const COMMAND_NOTES: Readonly<
	Record<
		string,
		{
			readonly guide: string;
			readonly notes: readonly string[];
			readonly messageUsage?: readonly string[];
			/** Settings that turn it on, for one that's off at first. */
			readonly turnOn?: string;
		}
	>
> = {
	warn: {
		guide: "moderation/punishments",
		turnOn: "Moderation › Punishments",
		notes: [
			"The member can still use the server normally. The warning is saved, and counts toward escalation.",
			"Warnings are permanent unless you add a duration or set a default."
		]
	},
	mute: {
		guide: "moderation/punishments",
		turnOn: "Moderation › Punishments",
		notes: [
			"Uses Discord's timeout, so the member can't type, react or talk in voice anywhere in the server.",
			"You have to add a duration, unless your server has a default.",
			"Administrators can't be muted. Discord doesn't allow it."
		]
	},
	unmute: {
		guide: "moderation/punishments",
		turnOn: "Moderation › Punishments",
		notes: ["Ends any timeout, including one given in Discord itself."]
	},
	kick: {
		guide: "moderation/punishments",
		turnOn: "Moderation › Punishments",
		notes: ["The member can rejoin with any invite. Use a ban to keep them out."]
	},
	ban: {
		guide: "moderation/punishments",
		turnOn: "Moderation › Punishments",
		notes: [
			"To ban someone who isn't in your server, use their user ID. They don't get a DM.",
			"Without a duration, the ban is permanent, unless your server has a different default."
		]
	},
	unban: {
		guide: "moderation/punishments",
		turnOn: "Moderation › Punishments",
		notes: [
			"The person doesn't get a DM, because Repaint can't message people outside your server."
		]
	},
	masswarn: {
		guide: "moderation/punishments",
		turnOn: "Moderation › Punishments",
		notes: [
			"Takes up to 10 people. Each line is one reason, for everyone at its start.",
			"Each line can have a length after the people it's for. Without one, warnings use your server's default.",
			"You also need access to /warn."
		]
	},
	massmute: {
		guide: "moderation/punishments",
		turnOn: "Moderation › Punishments",
		notes: [
			"Takes up to 10 people. Each line is one reason, for everyone at its start.",
			"Every line needs a length, unless your server has a default.",
			"You also need access to /mute."
		]
	},
	massunmute: {
		guide: "moderation/punishments",
		turnOn: "Moderation › Punishments",
		notes: [
			"Takes up to 10 people. Each line is one reason, for everyone at its start.",
			"You also need access to /unmute."
		]
	},
	masskick: {
		guide: "moderation/punishments",
		turnOn: "Moderation › Punishments",
		notes: [
			"Takes up to 10 people. Each line is one reason, for everyone at its start.",
			"You also need access to /kick."
		]
	},
	massban: {
		guide: "moderation/punishments",
		turnOn: "Moderation › Punishments",
		notes: [
			"Takes up to 10 people. Each line is one reason, for everyone at its start.",
			"Use user IDs for people who aren't in your server.",
			"You also need access to /ban."
		]
	},
	massunban: {
		guide: "moderation/punishments",
		turnOn: "Moderation › Punishments",
		notes: [
			"Takes up to 10 people. Each line is one reason, for everyone at its start.",
			"Use user IDs, one or more on each line.",
			"You also need access to /unban."
		]
	},
	"list-infractions": {
		guide: "moderation/infractions",
		turnOn: "Moderation › Punishments",
		notes: [
			"Members can list their own infractions. To see someone else's, you need access to /inspect-infraction.",
			"You can use several filters together."
		]
	},
	"inspect-infraction": {
		guide: "moderation/infractions",
		turnOn: "Moderation › Punishments",
		notes: ["The ID works with or without the #."]
	},
	"update-infraction-reason": {
		guide: "moderation/infractions",
		turnOn: "Moderation › Punishments",
		messageUsage: ["!update-infraction-reason [id] <reason>"],
		notes: [
			"Without an ID, this changes your own latest infraction.",
			"In a message command, a number at the start is always read as the ID."
		]
	},
	"update-infraction-expiration": {
		guide: "moderation/infractions",
		turnOn: "Moderation › Punishments",
		messageUsage: ["!update-infraction-expiration [id] <expiration> [reason]"],
		notes: [
			"This also changes when the mute or ban ends in Discord.",
			"The new time counts from now."
		]
	},
	"delete-infraction": {
		guide: "moderation/infractions",
		turnOn: "Moderation › Punishments",
		notes: [
			"You can't restore a deleted infraction. The mute or ban stays, unless you add the undo option."
		]
	},
	"clear-infractions": {
		guide: "moderation/infractions",
		turnOn: "Moderation › Punishments",
		messageUsage: [
			"!clear-infractions <target> [reason] [--count <number>] [--latest] [--oldest] [--undo-punishment]"
		],
		notes: [
			"Repaint asks you to confirm within a minute.",
			"The undo option only lifts the latest mute or ban that's still active."
		]
	},
	evidence: {
		guide: "moderation/evidence",
		turnOn: "Moderation › Punishments",
		messageUsage: [
			"!evidence [id] <links or text…> [--files] [--no-files]",
			"!evidence delete <evidence ids…>"
		],
		notes: [
			"Without an infraction ID, the evidence is added to your own latest infraction.",
			"To delete evidence, you need a role under Can delete evidence, Manage Server, or Administrator.",
			"If your server saves files, you can attach them to the command or reply to a message that has them."
		]
	},
	note: {
		guide: "moderation/infractions",
		notes: ["Members never see notes, and notes never count toward escalation."]
	},
	purge: {
		guide: "moderation/messages",
		notes: [
			"You and Repaint both need View Channel, Read Message History and Manage Messages in the channel.",
			"Only one purge can run in a channel at a time.",
			"Messages Repaint didn't save stay, such as ones sent before it joined."
		]
	},
	"search-messages": {
		guide: "moderation/messages",
		messageUsage: [
			"!search-messages <count> <user> [--user <more users…>] [--channel <channels…>] [--before <message>] [--after <message>]"
		],
		notes: [
			"Searches the messages Repaint has saved, including deleted ones.",
			"Repaint only searches channels that you can read."
		]
	},
	slowmode: {
		guide: "moderation/messages",
		notes: [
			"Put + or - in front of a time to change the current slowmode by that much.",
			"You and Repaint both need Manage Channels in the channel. The maximum is 6 hours."
		]
	},
	lock: {
		guide: "moderation/lockdown",
		notes: [
			"A lock with a duration ends automatically. The duration can be from 1 minute to 1 year."
		]
	},
	unlock: {
		guide: "moderation/lockdown",
		notes: ["Restores the permissions the channel had before the lock."]
	},
	lockdown: {
		guide: "moderation/lockdown",
		notes: ["First choose your lockdown channels under Moderation › Lockdown."]
	},
	nickname: {
		guide: "commands/using-commands",
		notes: [
			"Censor gives the member a neutral nickname, such as “User A1B2C3D4”.",
			"Both you and Repaint must be above the member in the role list."
		]
	},
	userinfo: { guide: "commands/using-commands", notes: [] },
	avatar: { guide: "commands/using-commands", notes: [] },
	"Report Message": {
		guide: "moderation/reports",
		turnOn: "Moderation › Message reports",
		notes: ["Right-click a message, or hold it on a phone, then choose Apps."]
	},
	reports: {
		guide: "moderation/reports",
		turnOn: "Moderation › Message reports",
		notes: ["The blacklist stops a member from reporting, for a set time or permanently."]
	},
	"clear-reports": {
		guide: "moderation/reports",
		turnOn: "Moderation › Message reports",
		notes: ["Repaint asks you to confirm first."]
	},
	request: {
		guide: "moderation/ban-requests",
		turnOn: "Moderation › Ban requests",
		notes: []
	},
	"clear-ban-requests": {
		guide: "moderation/ban-requests",
		turnOn: "Moderation › Ban requests",
		notes: ["Repaint asks you to confirm first."]
	},
	quick: {
		guide: "moderation/quick-actions",
		turnOn: "Moderation › Quick actions",
		notes: ["Each moderator sets up their own emoji."]
	},
	"Punish Author": {
		guide: "commands/using-commands",
		turnOn: "Commands › Built-in",
		notes: [
			"The form can give any of the four punishments, so by default it takes Timeout Members, Kick Members and Ban Members.",
			"The author's last 5 messages in the channel, up to the one you chose, are added as a transcript. You can change the number on the dashboard.",
			"The message's files are saved too, if your server saves files from replies.",
			"You can also purge their last 1 to 100 messages in the channel, if you have Manage Messages there. The message you chose counts as the first, so 1 deletes only that one. Messages older than 14 days can't be deleted."
		]
	},
	"Purge From Here": {
		guide: "moderation/messages",
		turnOn: "Commands › Built-in",
		notes: [
			"Deletes everyone's messages. Right-click the oldest one you want gone.",
			"Repaint shows how many messages it will delete, and asks you to confirm.",
			"Messages sent after you open the menu are never deleted, and neither are messages older than 14 days."
		]
	},
	"Purge User From Here": {
		guide: "moderation/messages",
		turnOn: "Commands › Built-in",
		notes: [
			"Only deletes messages from the author of the one you chose. Right-click the oldest one you want gone.",
			"Repaint shows how many messages it will delete, and asks you to confirm.",
			"Messages sent after you open the menu are never deleted, and neither are messages older than 14 days."
		]
	},
	"Add as Evidence": {
		guide: "moderation/evidence",
		turnOn: "Commands › Built-in",
		notes: [
			"Saves a transcript of the author's last 5 messages in the channel, up to the one you chose. You can change the number on the dashboard.",
			"It goes to the latest infraction you gave in the server, whoever wrote the message. Repaint tells you which one it was."
		]
	},
	Punish: {
		guide: "commands/using-commands",
		turnOn: "Commands › Built-in",
		notes: [
			"The form can give any of the four punishments, so by default it takes Timeout Members, Kick Members and Ban Members.",
			"You can also purge their last 1 to 100 messages in the channel you're in, if you have Manage Messages there."
		]
	},
	"View Infractions": {
		guide: "moderation/infractions",
		turnOn: "Commands › Built-in",
		notes: [
			"Anyone with access to it also sees other people's infractions in /list-infractions."
		]
	},
	"User Info": {
		guide: "commands/using-commands",
		turnOn: "Commands › Built-in",
		notes: ["Shows the same as /userinfo."]
	},
	"Add Note": {
		guide: "moderation/infractions",
		turnOn: "Commands › Built-in",
		notes: ["Members never see notes."]
	},
	"Request Ban": {
		guide: "moderation/ban-requests",
		turnOn: "Commands › Built-in",
		notes: ["Ban requests have to be on."]
	},
	help: {
		guide: "commands/using-commands",
		notes: ["Only shows commands that are on in your server."]
	},
	highlights: {
		guide: "server/highlights",
		turnOn: "Highlights",
		notes: ["Only you can see your highlights."]
	},
	ping: { guide: "server/troubleshooting", notes: [] }
};

/**
 * Finds a command by its page's address.
 *
 * @param slug The address under `/docs/`, such as `commands/ban`.
 * @returns The command, or undefined.
 */
export function commandOf(slug: string): BuiltInCommand | undefined {
	return slug.startsWith("commands/")
		? COMMANDS.find(command => slugify(command.name) === slug.slice("commands/".length))
		: undefined;
}

/**
 * Names a command the way it's typed.
 *
 * @param command The command.
 * @returns Such as `/ban`, or `Report Message` for one in a menu.
 */
export function commandTitle(command: BuiltInCommand): string {
	return command.menu ? command.name : `/${command.name}`;
}
