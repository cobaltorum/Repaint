import { Member, GuildChannel, Channel, PermissionsBitField } from "@repaint/discord-core";
import { PermissionFlagsBits, ChannelType, Snowflake } from "@discordjs/core";
import { ResponseRenderResult, createExecutorMemberVariables } from "@repaint/responses";
import { client } from "@root/Runtime.js";
import { GuildConfig } from "@config/GuildConfig.js";
import { isDiscordNotFoundError, isHiddenChannel, captureError } from "@lib/Utils.js";

/**
 * Determines if the executor has a higher role hierarchy than the target member.
 *
 * @param executor The member executing the action.
 * @param target The member being acted upon.
 * @returns True if the executor has a higher role hierarchy than the target, false otherwise.
 */
export function hasRoleHierarchy(executor: Member, target: Member): boolean {
	if (executor.guildId !== target.guildId) return false;
	if (executor.id === target.id) return false;

	const guild = client.state.guilds.get(executor.guildId);
	if (!guild) return false;

	if (target.id === guild.ownerId) return false;
	if (executor.id === guild.ownerId) return true;

	const executorRole = executor.highestRole;
	const targetRole = target.highestRole;

	if (!executorRole || !targetRole) return false;

	return executorRole.comparePositionTo(targetRole) > 0;
}

/**
 * Something a moderator has Repaint do through a feature, such as punishing from a report.
 */
export type DelegatedAction = "Warn" | "Mute" | "Unmute" | "Kick" | "Ban" | "Unban" | "Delete";

/**
 * What doing an action yourself takes: the command that does it, and its Discord permission.
 */
interface ActionRequirement {
	/**
	 * The command that does the same thing.
	 */
	readonly command: string;

	/**
	 * The Discord permission it needs, or null when it needs none.
	 */
	readonly permission: bigint | null;

	/**
	 * What Discord calls that permission.
	 */
	readonly permissionName: string | null;
}

/**
 * What each action takes when a moderator does it themselves.
 */
const ACTION_REQUIREMENTS: Readonly<Record<DelegatedAction, ActionRequirement>> = {
	Warn: { command: "warn", permission: null, permissionName: null },
	Mute: {
		command: "mute",
		permission: PermissionFlagsBits.ModerateMembers,
		permissionName: "Timeout Members"
	},
	Unmute: {
		command: "unmute",
		permission: PermissionFlagsBits.ModerateMembers,
		permissionName: "Timeout Members"
	},
	Kick: {
		command: "kick",
		permission: PermissionFlagsBits.KickMembers,
		permissionName: "Kick Members"
	},
	Ban: {
		command: "ban",
		permission: PermissionFlagsBits.BanMembers,
		permissionName: "Ban Members"
	},
	Unban: {
		command: "unban",
		permission: PermissionFlagsBits.BanMembers,
		permissionName: "Ban Members"
	},
	Delete: {
		command: "purge",
		permission: PermissionFlagsBits.ManageMessages,
		permissionName: "Manage Messages"
	}
};

/**
 * Options for {@link findMissingDiscordPermission}.
 */
export interface DiscordPermissionCheck {
	/**
	 * The guild configuration, which knows who may run each command.
	 */
	readonly config: GuildConfig;

	/**
	 * The moderator acting through Repaint.
	 */
	readonly member: Member;

	/**
	 * What they're having Repaint do.
	 */
	readonly action: DelegatedAction;

	/**
	 * The channel it happens in, for an action whose permission is per channel, such as deleting
	 * a message.
	 */
	readonly channel?: GuildChannel | null;

	/**
	 * Whether only the Discord permission counts, not whether they can run the matching command.
	 */
	readonly skipsCommand?: boolean;
}

/**
 * Finds why a moderator may not have Repaint do something they couldn't do themselves, for a feature
 * that requires Discord permissions. Doing it themselves takes both the matching command and its
 * Discord permission, so acting through Repaint takes the same.
 *
 * @param check The moderator, the action, and where it happens.
 * @returns Why they may not, worded to follow "because", or null when they may.
 */
export async function findMissingDiscordPermission(
	check: DiscordPermissionCheck
): Promise<string | null> {
	const { config, member, action, channel, skipsCommand = false } = check;
	const requirement = ACTION_REQUIREMENTS[action];

	if (member.permissions.has(PermissionFlagsBits.Administrator)) return null;

	const isTimedOut = (member.communicationDisabledUntil?.getTime() ?? 0) > Date.now();
	if (isTimedOut) return "you're timed out";

	if (!skipsCommand) {
		const canRunCommand = await config.canExecuteApplicationCommand(
			member,
			requirement.command
		);
		if (!canRunCommand) return `you can't use /${requirement.command}`;
	}

	if (requirement.permission === null) return null;

	const permissions = channel ? channel.permissionsFor(member) : member.permissions;
	if (permissions.has(requirement.permission)) return null;

	const where = channel ? ` in <#${channel.id}>` : "";
	return `you need the ${requirement.permissionName} permission${where}`;
}

/**
 * Refuses a member who can't run a command where they are, for the forms and buttons it opened:
 * the command may have been turned off, or their access taken away, since.
 *
 * @param interaction Who's asking, and where.
 * @param config The server's configuration.
 * @param commandName The command.
 * @returns The refusal, or null when they can run it.
 */
export async function findCommandRefusal(
	interaction: { readonly member: Member; readonly channelId: Snowflake | null },
	config: GuildConfig,
	commandName: string
): Promise<ResponseRenderResult | null> {
	const { member, channelId } = interaction;
	const variables = {
		command_name: commandName,
		...createExecutorMemberVariables(member)
	};

	if (!config.isCommandEnabled(commandName)) return config.render("command.disabled", variables);
	if (!(await config.canExecuteApplicationCommand(member, commandName)))
		return config.render("command.permission_denied", variables);

	const channel = channelId ? await client.fetchChannel(channelId).catch(() => null) : null;

	if (
		channel?.isGuildBased() &&
		(await config.canExecuteApplicationCommandInChannel(member, channel, commandName)) !==
			true
	)
		return config.render("command.permission_denied", variables);

	return null;
}

/**
 * Channels whose chat Discord opens only to members who can connect.
 */
const VOICE_TYPES: ReadonlySet<ChannelType> = new Set([
	ChannelType.GuildVoice,
	ChannelType.GuildStageVoice
]);

/**
 * A channel a member can see, with their permissions where it's placed.
 */
interface ChannelInSight {
	/** The channel. */
	readonly channel: GuildChannel;

	/** The member's permissions in it, or in the channel a thread is in. */
	readonly permissions: PermissionsBitField;
}

/**
 * Gets a channel's name for a member who can see the channel in Discord.
 *
 * @param guildId The server being asked about. Another server's channel is never named.
 * @param channelId The channel.
 * @param viewer The member asking, as they are now.
 * @returns The name, or null when the member can't see the channel or it can't be told.
 */
export function visibleChannelName(
	guildId: string,
	channelId: string,
	viewer: Member
): string | null {
	return (
		findInSight(guildId, client.state.channels.peek(channelId), viewer)?.channel.name ?? null
	);
}

/**
 * Checks whether a member can read what was posted in a channel: they see it and can read its
 * history, and for a voice channel's chat, connect to it. A thread the bot doesn't hold, such as
 * an archived one, is asked of Discord.
 *
 * @param guildId The server being asked about. Another server's channel is never readable.
 * @param channelId The channel.
 * @param viewer The member asking, as they are now.
 * @returns Whether they can, which is false wherever it can't be told.
 */
export async function canReadChannel(
	guildId: string,
	channelId: string,
	viewer: Member
): Promise<boolean> {
	const channel =
		client.state.channels.peek(channelId) ?? (await fetchChannel(guildId, channelId));
	const found = findInSight(guildId, channel, viewer);

	if (!found) return false;
	if (!found.permissions.has(PermissionFlagsBits.ReadMessageHistory)) return false;

	return (
		!VOICE_TYPES.has(found.channel.type) || found.permissions.has(PermissionFlagsBits.Connect)
	);
}

/**
 * Finds a channel a member can see. Where the bot can't tell, the answer is no: a channel it
 * doesn't hold, one Discord hides from it, or another server's. A thread follows the channel it's
 * in, and since who was added to a private thread isn't known, only those who manage threads there
 * see it.
 *
 * @param guildId The server being asked about.
 * @param channel The channel, if the bot has it.
 * @param viewer The member.
 * @returns The channel and the member's permissions, or null.
 */
function findInSight(
	guildId: string,
	channel: Channel | null | undefined,
	viewer: Member
): ChannelInSight | null {
	if (!channel?.isGuildBased() || channel.guildId !== guildId) return null;

	const placed = channel.isThread()
		? channel.parentId
			? client.state.channels.peek(channel.parentId)
			: null
		: channel;

	if (!placed?.isGuildBased() || placed.guildId !== guildId || isHiddenChannel(placed))
		return null;

	const permissions = placed.permissionsFor(viewer);

	if (!permissions.has(PermissionFlagsBits.ViewChannel)) return null;
	if (
		channel.type === ChannelType.PrivateThread &&
		!permissions.has(PermissionFlagsBits.ManageThreads)
	)
		return null;

	return { channel, permissions };
}

/**
 * Asks Discord for a channel the bot doesn't hold.
 *
 * @param guildId The server, for reporting.
 * @param channelId The channel.
 * @returns The channel, or null when it's gone or the bot can't see it.
 */
async function fetchChannel(guildId: string, channelId: string): Promise<Channel | null> {
	try {
		return await client.fetchChannel(channelId);
	} catch (error) {
		const status =
			typeof error === "object" && error !== null && "status" in error
				? error.status
				: null;

		if (!isDiscordNotFoundError(error) && status !== 403)
			captureError(error, "Could not read a flagged message's channel.", {
				guild_id: guildId
			});

		return null;
	}
}
