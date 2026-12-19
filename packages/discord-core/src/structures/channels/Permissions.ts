import { OverwriteType, PermissionFlagsBits, type Snowflake } from "@discordjs/core";

import type Client from "../../Client.js";
import { PermissionsBitField } from "../bitfields/index.js";
import type { Member, Role } from "../guilds/index.js";
import type { PermissionOverwrite } from "./Components.js";

/**
 * A guild member or role whose effective permissions can be resolved.
 */
export type PermissionTarget = Member | Role;

/**
 * Resolves a member or role's guild-wide permissions from cached guild roles.
 *
 * @param client The client whose state contains the guild and its roles.
 * @param guildId The guild in which to resolve permissions.
 * @param target The member or role whose permissions should be resolved.
 * @returns The target's effective guild-wide permissions, or an empty bit field
 * when the target belongs to another guild.
 */
export function resolveGuildPermissions(
	client: Client,
	guildId: Snowflake,
	target: PermissionTarget
): PermissionsBitField {
	if (target.guildId !== guildId) return new PermissionsBitField();

	if ("user" in target && client.state.guilds.get(guildId)?.ownerId === target.id) {
		return new PermissionsBitField(PermissionsBitField.All);
	}

	let permissions = client.state.roles.get(guildId)?.permissions.bitField ?? 0n;

	if ("user" in target) {
		for (const roleId of target.roles) {
			permissions |= client.state.roles.get(roleId)?.permissions.bitField ?? 0n;
		}
	} else {
		permissions |= target.permissions.bitField;
	}

	return permissions & PermissionFlagsBits.Administrator
		? new PermissionsBitField(PermissionsBitField.All)
		: new PermissionsBitField(applyTimeout(permissions, target));
}

/**
 * Resolves a member or role's effective permissions after applying channel
 * overwrites in Discord's precedence order.
 *
 * @param client The client whose state contains the guild and its roles.
 * @param guildId The guild containing the channel.
 * @param overwrites The channel's permission overwrites, keyed by target ID.
 * @param target The member or role whose permissions should be resolved.
 * @returns The target's effective permissions in the channel.
 */
export function resolveChannelPermissions(
	client: Client,
	guildId: Snowflake,
	overwrites: ReadonlyMap<Snowflake, PermissionOverwrite>,
	target: PermissionTarget
): PermissionsBitField {
	if (target.guildId !== guildId) return new PermissionsBitField();

	const guildPermissions = resolveGuildPermissions(client, guildId, target);
	if (guildPermissions.has(PermissionFlagsBits.Administrator, false)) {
		return guildPermissions;
	}

	let permissions = guildPermissions.bitField;
	permissions = applyOverwrite(permissions, overwrites.get(guildId));

	if ("user" in target) {
		let roleAllow = 0n;
		let roleDeny = 0n;

		for (const roleId of target.roles) {
			const overwrite = overwrites.get(roleId);
			if (!overwrite || overwrite.type !== OverwriteType.Role) continue;

			roleAllow |= overwrite.allow.bitField;
			roleDeny |= overwrite.deny.bitField;
		}

		permissions &= ~roleDeny;
		permissions |= roleAllow;

		const memberOverwrite = overwrites.get(target.id);
		if (memberOverwrite?.type === OverwriteType.Member) {
			permissions = applyOverwrite(permissions, memberOverwrite);
		}
	} else if (target.id !== guildId) {
		const roleOverwrite = overwrites.get(target.id);
		if (roleOverwrite?.type === OverwriteType.Role) {
			permissions = applyOverwrite(permissions, roleOverwrite);
		}
	}

	return new PermissionsBitField(applyTimeout(permissions, target));
}

/** Restricts timed-out members after overwrites; owner/admin bypasses happen before this step. */
function applyTimeout(permissions: bigint, target: PermissionTarget): bigint {
	return "user" in target && (target.communicationDisabledUntil?.getTime() ?? 0) > Date.now()
		? permissions & (PermissionFlagsBits.ViewChannel | PermissionFlagsBits.ReadMessageHistory)
		: permissions;
}

/**
 * Applies one permission overwrite to a packed permission value.
 *
 * @param permissions The permissions to modify.
 * @param overwrite The overwrite to apply, when present.
 * @returns The packed permissions after applying denied and allowed bits.
 */
function applyOverwrite(permissions: bigint, overwrite: PermissionOverwrite | undefined): bigint {
	if (!overwrite) return permissions;
	return (permissions & ~overwrite.deny.bitField) | overwrite.allow.bitField;
}
