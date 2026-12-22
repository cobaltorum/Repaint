import type { BuiltInCommandDefinition, RawGuildConfig, ServerLimits } from "@repaint/config";
import type { DashboardPlan } from "@repaint/dashboard-contracts";

/**
 * A server the signed-in user can open.
 */
export interface Server {
	readonly id: string;
	readonly name: string;
	readonly iconUrl: string | null;
	/** Whether Repaint is in the server. */
	readonly installed: boolean;
	/** Whether Repaint can reach the server now. */
	readonly available: boolean;
	/** Whether the user can change its settings, not only moderate it. */
	readonly canEditSettings: boolean;
	/** Whether it moved from v1. */
	readonly isFromV1: boolean;
	/** Whether it's only listed because developer mode is on. */
	readonly isDeveloperOnly: boolean;
}

/**
 * The signed-in user.
 */
export interface User {
	readonly id: string;
	readonly username: string;
	readonly displayName: string;
	readonly avatarUrl: string | null;
}

/**
 * What every signed-in page knows.
 */
export interface SignedIn {
	readonly user: User;
	/** Sent with every change, so another site can't make one. */
	readonly csrfToken: string;
}

/**
 * A role, as pickers show it.
 */
export interface Role {
	readonly id: string;
	readonly name: string;
	/** The role's color as a number, 0 for none. */
	readonly color: number;
}

/**
 * A channel, as pickers show it.
 */
export interface Channel {
	readonly id: string;
	readonly name: string;
	readonly type: number;
	/** Whether everyone in the server can see it. */
	readonly isPublic: boolean;
	/** Whether Repaint can delete other senders' messages in it. */
	readonly isManageable: boolean;
}

/**
 * A built-in command, as the commands page lists it.
 */
export type BuiltInCommand = Readonly<BuiltInCommandDefinition>;

/**
 * One server's settings, open for editing.
 */
export interface Workspace extends SignedIn {
	readonly server: Omit<Server, "isFromV1" | "isDeveloperOnly">;
	/** Whether the user can change who has dashboard access. */
	readonly canManageAccess: boolean;
	/** Whether the user can open the moderation dashboard, which developer mode doesn't give. */
	readonly canModerate: boolean;
	/** Whether developer mode is on, so Discord permissions aren't checked. */
	readonly isDeveloper: boolean;
	/**
	 * The commands whose v1 permissions must be synced before Repaint does anything, or null when
	 * the server isn't locked.
	 */
	readonly lockedCommands: readonly string[] | null;
	readonly config: RawGuildConfig;
	/** The saved settings' version, so a save can't overwrite someone else's. */
	readonly revision: string;
	/** Repaint's built-in commands, with the aliases each has by default. */
	readonly commands: readonly BuiltInCommand[];
	/** What a new custom command can start from, Blank first. */
	readonly presets: readonly {
		readonly name: string;
		readonly command: RawGuildConfig["commands"]["custom"][number];
	}[];
	readonly roles: readonly Role[];
	readonly channels: readonly Channel[];
	readonly tier: number;
	/** The server's value for every limit: its tier's, raised by any override. */
	readonly limits: ServerLimits;
	/** The tier grants behind the plan, how full each store is, and the open records that count. */
	readonly plan: Pick<DashboardPlan, "grants" | "storage" | "records">;
	/** What this Repaint instance can do: AI scans, reading profiles, and reading custom statuses. */
	readonly instance: {
		readonly hasOpenAI: boolean;
		readonly hasAccountKey: boolean;
		readonly readsStatuses: boolean;
	};
}
