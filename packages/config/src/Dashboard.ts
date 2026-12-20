import { z } from "zod";

/** A Discord snowflake accepted by an explicit access grant. */
const DiscordId = z.string().regex(/^\d{17,20}$/, "Provide a Discord ID.");

/**
 * Additional guild members and roles allowed to edit the dashboard, or only to open its moderation
 * dashboard.
 */
export const DashboardConfigSchema = z.object({
	/** Members granted dashboard access while they belong to this server. */
	users: z.array(DiscordId).max(100).default([]),

	/** Roles whose members receive dashboard access. */
	roles: z.array(DiscordId).max(100).default([]),

	/**
	 * Members who can open the moderation dashboard while they belong to this server. It grants
	 * the moderation dashboard only: not settings, and not reviewing reports, ban requests, or AI
	 * Auto Moderation cases, which keep their own reviewers.
	 */
	moderation_users: z.array(DiscordId).max(100).default([]),

	/** Roles whose members can open the moderation dashboard, as `moderation_users` can. */
	moderation_roles: z.array(DiscordId).max(100).default([]),

	/**
	 * Whether saving a setting that makes Repaint act takes the Discord permissions to do that
	 * yourself, such as Ban Members for an automod rule that bans. Only the owner and
	 * administrators can turn it off.
	 */
	require_editor_permissions: z.boolean().default(true)
});

/** The additional access grants configured by a server administrator. */
export interface DashboardConfig {
	/** Members granted dashboard access while they belong to this server. */
	readonly users: readonly string[];

	/** Roles whose members receive dashboard access. */
	readonly roles: readonly string[];

	/** Members who can open the moderation dashboard. */
	readonly moderation_users: readonly string[];

	/** Roles whose members can open the moderation dashboard. */
	readonly moderation_roles: readonly string[];

	/** Whether saving a setting that makes Repaint act takes the permissions to do that yourself. */
	readonly require_editor_permissions: boolean;
}

/** A verified member's dashboard capabilities. */
export interface DashboardAccess {
	/** Whether the member can read and edit this server's configuration. */
	readonly allowed: boolean;

	/**
	 * Whether the member can open the moderation dashboard. Everyone with settings access can, and
	 * so can its own grants.
	 */
	readonly canModerate: boolean;

	/** Whether the member can change dashboard grants. */
	readonly canManageAccess: boolean;

	/** Whether developer mode gave the settings access, so no Discord permission is asked for. */
	readonly isDeveloper?: boolean;
}

/**
 * Resolves dashboard access from verified membership and guild permissions.
 */
export function resolveDashboardAccess(data: {
	/** The guild owner's Discord ID. */
	ownerId: string;

	/** The verified guild member's Discord ID. */
	userId: string;

	/** The verified member's role IDs. */
	roles: readonly string[];

	/** Guild permissions calculated from the member's current roles. */
	permissions: bigint;

	/** The guild's persisted dashboard grants. */
	config: DashboardConfig;
}): DashboardAccess {
	const { config } = data;
	const canManageAccess = data.ownerId === data.userId || (data.permissions & 8n) !== 0n;
	const allowed =
		canManageAccess ||
		(data.permissions & 32n) !== 0n ||
		config.users.includes(data.userId) ||
		data.roles.some(role => config.roles.includes(role));

	return {
		allowed,
		canModerate:
			allowed ||
			config.moderation_users.includes(data.userId) ||
			data.roles.some(role => config.moderation_roles.includes(role)),
		canManageAccess
	};
}

/**
 * Checks whether a member may delete infraction evidence: the server's owner, members with
 * Administrator or Manage Server, and members with one of the evidence manager roles. Adding
 * evidence takes no more than issuing infractions does.
 */
export function canManageEvidence(data: {
	/** The guild owner's Discord ID. */
	ownerId: string | undefined;

	/** The member's Discord ID. */
	userId: string;

	/** The member's role IDs. */
	roles: readonly string[];

	/** Guild permissions calculated from the member's current roles. */
	permissions: bigint;

	/** The roles allowed to manage evidence, `infractions.evidence_manager_roles`. */
	managerRoles: readonly string[];
}): boolean {
	return (
		data.ownerId === data.userId ||
		(data.permissions & (8n | 32n)) !== 0n ||
		data.roles.some(role => data.managerRoles.includes(role))
	);
}

/**
 * Prevents delegated users and members with Manage Server from changing dashboard grants.
 */
export function assertDashboardGrants(data: {
	/** Whether the actor owns the server or has Administrator. */
	canManageAccess: boolean;

	/** The currently persisted grants. */
	current: DashboardConfig;

	/** The proposed grants from an untrusted configuration draft. */
	next: DashboardConfig;
}): void {
	if (
		!data.canManageAccess &&
		(JSON.stringify(data.current.users) !== JSON.stringify(data.next.users) ||
			JSON.stringify(data.current.roles) !== JSON.stringify(data.next.roles) ||
			JSON.stringify(data.current.moderation_users) !==
				JSON.stringify(data.next.moderation_users) ||
			JSON.stringify(data.current.moderation_roles) !==
				JSON.stringify(data.next.moderation_roles) ||
			data.current.require_editor_permissions !== data.next.require_editor_permissions)
	)
		throw new Error("Only the server owner and administrators can change dashboard access.");
}
