import { resolveIdReference } from "@repaint/config";
import { ResponseBody, createTargetMemberVariables } from "@repaint/responses";
import { Message, Member, Role } from "@repaint/discord-core";
import { PermissionFlagsBits } from "@discordjs/core";
import { BotOperationError } from "@lib/BotErrors.js";
import { isDiscordNotFoundError, captureError } from "@lib/Utils.js";
import { client } from "@root/Runtime.js";
import { sendLog } from "@lib/Logging.js";
import { GuildConfig } from "@config/GuildConfig.js";
import Nickname from "@root/commands/Nickname.js";

/**
 * A rendered action message and the configured targets that decide where it goes.
 */
interface ActionMessageData {
	/**
	 * The guild that owns the action; the channel must belong to it.
	 */
	guildId: string;

	/**
	 * The rendered message body.
	 */
	body: ResponseBody;

	/**
	 * The configured channel ID or `${variable}`.
	 */
	channelId: string;

	/**
	 * The configured reply target ID or `${variable}`, or null for no reply.
	 */
	referenceId: string | null;

	/**
	 * The delay before the sent message is deleted, in milliseconds, or null to keep it.
	 */
	deleteAfterMs: number | null;

	/**
	 * The runtime variables that `${variable}` targets resolve against.
	 */
	variables: Readonly<Record<string, unknown>>;
}

/**
 * Sends a Create Message action's rendered message.
 *
 * A channel that resolves to nothing skips the message, which is expected when, for example, a
 * blocked message has no source channel. A missing or deleted reply target sends without a reply.
 *
 * @param data The rendered message, its targets, and the variables they resolve against.
 * @returns The sent message, or null when the channel did not resolve.
 * @throws BotOperationError If the channel is not a channel of the action's guild.
 */
export async function sendActionMessage(data: ActionMessageData): Promise<Message | null> {
	const channelId = resolveIdReference(data.channelId, data.variables);
	if (!channelId) return null;

	const channel = await client.fetchChannel(channelId);
	if (!channel.isGuildBased() || channel.guildId !== data.guildId) {
		throw new BotOperationError("channel_configuration");
	}

	const referenceId = resolveIdReference(data.referenceId, data.variables);
	const messageReference = referenceId
		? { message_reference: { message_id: referenceId, fail_if_not_exists: false } }
		: {};

	const message = await client.createChannelMessage(channel.id, {
		...data.body,
		...messageReference
	});

	if (data.deleteAfterMs !== null) scheduleDeletion(message, data.deleteAfterMs);

	return message;
}

/**
 * Deletes a sent action message after a delay. Pending deletions do not survive a restart.
 *
 * @param message The sent message.
 * @param delayMs The delay before deletion, in milliseconds.
 */
function scheduleDeletion(message: Message, delayMs: number): void {
	const timer = setTimeout(() => {
		client.deleteChannelMessage(message.channelId, message.id).catch(error => {
			// Someone may have deleted the message already; that outcome is the goal.
			if (isDiscordNotFoundError(error)) return;

			captureError(error, "Could not delete an action message.", {
				channelId: message.channelId
			});
		});
	}, delayMs);

	timer.unref();
}

/**
 * Replaces a member's name and logs the change to the name log.
 *
 * @param data The member, their guild configuration, the new nickname, why it changed, and the
 * audit log reason.
 * @returns The member after the change, or null when Repaint can't change their nickname.
 */
export async function replaceName(data: {
	member: Member;
	config: GuildConfig;
	nickname: string;
	reason: string;
	auditLogReason: string;
}): Promise<Member | null> {
	const { member, config, nickname, reason, auditLogReason } = data;
	if (nickname === member.nickname) return member;
	if (await Nickname.nicknameBlocker(member)) return null;

	const previousName = member.displayName;
	const updated = await client.editGuildMember(
		member.guildId,
		member.id,
		{ nick: nickname },
		{ reason: auditLogReason }
	);

	await sendLog({
		config,
		category: "name_filter",
		key: "logging.name_filtered",
		variables: {
			...createTargetMemberVariables(member),
			previous_name: previousName,
			nickname,
			name_filter_reason: reason
		}
	});

	return updated;
}

/**
 * A role action applied to one member.
 */
interface RoleActionData {
	/**
	 * The guild containing the member.
	 */
	guildId: string;

	/**
	 * The member whose roles change, with current roles.
	 */
	member: Member;

	/**
	 * How the configured roles change the member's roles.
	 */
	type: "AddRoles" | "RemoveRoles" | "SetRoles";

	/**
	 * The configured roles.
	 */
	roles: readonly string[];

	/**
	 * The audit log reason.
	 */
	reason: string;
}

/**
 * Applies a role action with a single member update, or none when nothing would change.
 *
 * `SetRoles` keeps every role Repaint cannot edit, such as managed roles and roles above its own.
 *
 * Roles come from the client cache, so an unchanged member costs no REST call unless the
 * cache is missing one of the roles involved.
 *
 * @param data The member, action type, configured roles, and audit log reason.
 * @returns The member after the update, or the given member when nothing changed.
 * @throws BotOperationError If Repaint cannot manage the member or any configured role.
 */
export async function applyRoleAction(data: RoleActionData): Promise<Member> {
	const { guildId, member, type, roles, reason } = data;

	const bot = await client.fetchGuildMember(guildId, client.user.id);
	const guildRoles = await getGuildRoles(guildId, [...roles, ...member.roles]);
	const highest = bot.highestRole;

	if (!highest || !bot.permissions.has(PermissionFlagsBits.ManageRoles)) {
		throw new BotOperationError("role_configuration");
	}

	const isOwner = member.id === client.state.guilds.peek(guildId)?.ownerId;
	const isBelowBot =
		member.highestRole !== null && highest.comparePositionTo(member.highestRole) > 0;

	if (isOwner || !isBelowBot) throw new BotOperationError("role_configuration");

	const isEditable = (roleId: string): boolean => {
		const role = guildRoles.get(roleId);
		return Boolean(
			role && roleId !== guildId && !role.managed && highest.comparePositionTo(role) > 0
		);
	};

	if (roles.some(roleId => !isEditable(roleId))) {
		throw new BotOperationError("role_configuration");
	}

	const current = new Set(member.roles);
	const next = buildRoleList({ type, current, roles, isEditable });

	const isUnchanged =
		next.size === current.size && [...next].every(roleId => current.has(roleId));
	if (isUnchanged) return member;

	return client.editGuildMember(guildId, member.id, { roles: [...next] }, { reason });
}

/**
 * Looks up roles in the client cache, fetching the guild's roles only on a cache miss.
 *
 * @param guildId The guild that owns the roles.
 * @param roleIds The roles the action involves.
 * @returns Roles keyed by ID, including every requested role that exists.
 */
async function getGuildRoles(
	guildId: string,
	roleIds: readonly string[]
): Promise<ReadonlyMap<string, Role>> {
	const cached = new Map<string, Role>();

	for (const roleId of roleIds) {
		const role = client.state.roles.peek(roleId);
		if (!role || role.guildId !== guildId) return client.fetchGuildRoles(guildId);

		cached.set(roleId, role);
	}

	return cached;
}

/**
 * Computes a member's role list after a role action.
 *
 * @param data The action type, current roles, configured roles, and editability check.
 * @returns The member's complete role list after the action.
 */
function buildRoleList(data: {
	type: RoleActionData["type"];
	current: ReadonlySet<string>;
	roles: readonly string[];
	isEditable: (roleId: string) => boolean;
}): Set<string> {
	const { type, current, roles, isEditable } = data;

	switch (type) {
		case "AddRoles":
			return new Set([...current, ...roles]);
		case "RemoveRoles":
			return new Set([...current].filter(roleId => !roles.includes(roleId)));
		case "SetRoles": {
			const retained = [...current].filter(roleId => !isEditable(roleId));
			return new Set([...retained, ...roles]);
		}
	}
}
