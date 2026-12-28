import type { CommandFeature, RawGuildConfig } from "@repaint/config";

import type { BuiltInCommand } from "@/lib/Types";

/**
 * The groups built-in commands are listed under, in order.
 */
export const COMMAND_GROUPS = [
	"Punishments",
	"Infractions",
	"Channels and messages",
	"Members",
	"Reports and requests",
	"Right-click menus",
	"Utility"
] as const;

/**
 * Each built-in command's group and what it does, matching the bot's slash command description.
 * A command missing here is listed under Utility without a description.
 */
export const COMMAND_GUIDE: Readonly<
	Record<
		string,
		{ readonly group: (typeof COMMAND_GROUPS)[number]; readonly description: string }
	>
> = {
	warn: { group: "Punishments", description: "Record a warning for a user." },
	mute: { group: "Punishments", description: "Temporarily mute a member." },
	unmute: { group: "Punishments", description: "Remove a member's active mute." },
	kick: { group: "Punishments", description: "Remove a member from the server." },
	ban: { group: "Punishments", description: "Ban a user from the server." },
	unban: { group: "Punishments", description: "Remove a user's server ban." },
	masswarn: {
		group: "Punishments",
		description: "Warn up to 10 members at once, each with their own reason."
	},
	massmute: {
		group: "Punishments",
		description: "Mute up to 10 members at once, each with their own length and reason."
	},
	massunmute: {
		group: "Punishments",
		description: "Unmute up to 10 members at once."
	},
	masskick: {
		group: "Punishments",
		description: "Kick up to 10 members at once, each with their own reason."
	},
	massban: {
		group: "Punishments",
		description: "Ban up to 10 users at once, each with their own length and reason."
	},
	massunban: {
		group: "Punishments",
		description: "Unban up to 10 users at once."
	},
	"list-infractions": {
		group: "Infractions",
		description: "View your infractions or search another user's history."
	},
	"inspect-infraction": { group: "Infractions", description: "View a stored infraction." },
	"update-infraction-reason": {
		group: "Infractions",
		description: "Change the reason stored on an infraction, or on your last one."
	},
	"update-infraction-expiration": {
		group: "Infractions",
		description: "Change an infraction's expiration, or your last one's."
	},
	"delete-infraction": { group: "Infractions", description: "Delete a stored infraction." },
	evidence: {
		group: "Infractions",
		description: "Add evidence to an infraction, or delete evidence."
	},
	"clear-infractions": {
		group: "Infractions",
		description: "Clear a user's infractions, or only their latest or oldest few."
	},
	note: {
		group: "Infractions",
		description: "Add, view, edit, or remove private moderator notes on a user."
	},
	purge: {
		group: "Channels and messages",
		description:
			"Delete up to 1,000 messages. With a user and no channel, it deletes theirs in up to 10 channels."
	},
	"search-messages": {
		group: "Channels and messages",
		description:
			"Search up to 5 users' stored messages, optionally in up to 5 channels, as a transcript and text file."
	},
	slowmode: {
		group: "Channels and messages",
		description: "View or change a text channel's slowmode."
	},
	lock: {
		group: "Channels and messages",
		description: "Lock a channel so the configured roles can't send messages in it."
	},
	unlock: {
		group: "Channels and messages",
		description: "Unlock a channel, restoring the permissions its lock removed."
	},
	lockdown: {
		group: "Channels and messages",
		description: "Lock or unlock every channel configured for lockdown at once."
	},
	nickname: { group: "Members", description: "Set, censor, or clear a member's nickname." },
	userinfo: { group: "Members", description: "Show information about a user." },
	avatar: { group: "Members", description: "Show a user's global and server avatars." },
	"Report Message": {
		group: "Reports and requests",
		description: "Report a message to the server moderators."
	},
	reports: { group: "Reports and requests", description: "Manage the message report system." },
	"clear-reports": {
		group: "Reports and requests",
		description: "Clear every open message report at once."
	},
	"clear-ban-requests": {
		group: "Reports and requests",
		description: "Clear every open ban request at once."
	},
	request: { group: "Reports and requests", description: "Request a moderation action." },
	quick: {
		group: "Reports and requests",
		description: "Manage your reaction-triggered moderation actions."
	},
	"Punish Author": {
		group: "Right-click menus",
		description: "Warn, mute, kick or ban a message's author, with a transcript as evidence."
	},
	"Purge From Here": {
		group: "Right-click menus",
		description: "Delete a message and everything after it, up to 100 messages."
	},
	"Purge User From Here": {
		group: "Right-click menus",
		description:
			"Delete a message and everything its author sent after it, up to 100 messages."
	},
	"Add as Evidence": {
		group: "Right-click menus",
		description: "Add a transcript of a message to your latest infraction as evidence."
	},
	Punish: { group: "Right-click menus", description: "Warn, mute, kick or ban a member." },
	"View Infractions": {
		group: "Right-click menus",
		description: "View a user's infractions."
	},
	"User Info": { group: "Right-click menus", description: "Show information about a user." },
	"Add Note": {
		group: "Right-click menus",
		description: "Write a private moderator note on a user."
	},
	"Request Ban": { group: "Right-click menus", description: "Request a ban for a user." },
	help: {
		group: "Utility",
		description: "View available commands, aliases, and usage examples."
	},
	highlights: {
		group: "Utility",
		description: "Manage your message highlight notifications."
	},
	ping: { group: "Utility", description: "Get the roundtrip latency and websocket heartbeat." }
};

/**
 * What each feature that commands depend on is called on the Moderation page.
 */
export const COMMAND_FEATURE_NAMES: Readonly<Record<CommandFeature, string>> = {
	ban_requests: "ban requests",
	message_reports: "message reports",
	quick_actions: "quick mute or quick purge"
};

/**
 * Changes a built-in command's settings, dropping any value that matches the command's default, so
 * only differences are saved.
 *
 * @param config The settings being edited, which this changes.
 * @param command The command.
 * @param changes The new values. Undefined restores a default.
 */
export function changeCommand(
	config: RawGuildConfig,
	command: BuiltInCommand,
	changes: Partial<RawGuildConfig["commands"]["overrides"][string]>
): void {
	const { overrides } = config.commands;
	const defaults: Record<string, unknown> = {
		enabled: !command.isOffByDefault,
		ephemeral: config.commands.ephemeral,
		delete_input_after: null,
		delete_output_after: null,
		aliases: command.aliases
	};
	const next: Record<string, unknown> = { ...overrides[command.name], ...changes };

	for (const key of Object.keys(next))
		if (
			next[key] === undefined ||
			JSON.stringify(next[key]) === JSON.stringify(defaults[key])
		)
			delete next[key];

	if (Object.keys(next).length) overrides[command.name] = next;
	else delete overrides[command.name];
}

/**
 * Lists the commands that punish members or manage their infractions, which servers turn on from
 * the Punishments page, in the order they're described in.
 *
 * @param commands Repaint's built-in commands.
 * @returns The commands.
 */
export function punishmentCommands(commands: readonly BuiltInCommand[]): BuiltInCommand[] {
	const order = Object.keys(COMMAND_GUIDE);

	return commands
		.filter(command => command.isOffByDefault && !command.menu)
		.sort((left, right) => order.indexOf(left.name) - order.indexOf(right.name));
}

/**
 * Turns commands on or off, keeping their other settings.
 *
 * @param config The settings being edited, which this changes.
 * @param commands The commands.
 * @param enabled Whether they should be on.
 */
export function switchCommands(
	config: RawGuildConfig,
	commands: readonly BuiltInCommand[],
	enabled: boolean
): void {
	for (const command of commands) changeCommand(config, command, { enabled });
}

/**
 * The names message commands can go by: lowercase words joined by single dashes. Anything else,
 * such as "Report Message", is a context menu command.
 */
export const MESSAGE_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/**
 * Which command each name and alias runs now, built-in and custom alike, so a name can't be given
 * to two commands.
 *
 * @param builtIn Repaint's built-in commands.
 * @param config The settings being edited.
 * @returns The command each name runs.
 */
export function commandOwners(
	builtIn: readonly BuiltInCommand[],
	config: RawGuildConfig
): Map<string, string> {
	const owners = new Map<string, string>();

	for (const command of builtIn)
		for (const name of [
			command.name,
			...(config.commands.overrides[command.name]?.aliases ?? command.aliases)
		])
			owners.set(name, command.name);
	for (const command of config.commands.custom)
		for (const name of [command.name, ...command.aliases]) owners.set(name, command.name);

	return owners;
}
