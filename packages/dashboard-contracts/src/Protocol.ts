import type { ChannelJSON, RoleJSON } from "@repaint/discord-core";
import type { DashboardPlan } from "./Plan.js";

/**
 * Minimal native rule metadata required by the dashboard's rule selector.
 */
export interface NativeAutomodRuleSummary {
	/**
	 * Discord's trigger type, used to show the matching rule icon.
	 */
	triggerType: number;

	/**
	 * The Discord rule ID persisted by the mapping.
	 */
	id: string;
	/**
	 * The current name displayed in Discord.
	 */
	name: string;
	/**
	 * Whether Discord currently evaluates this rule.
	 */
	enabled: boolean;
	/**
	 * Discord action types that can start one follow-up execution.
	 */
	actions: number[];
}

/**
 * Native guild data returned on demand. Redis does not retain these entity collections.
 */
export interface GuildState {
	/**
	 * The current retained guild identity and availability reported by Discord.
	 */
	guild: {
		/**
		 * Discord snowflake identifying the guild.
		 */
		id: string;
		/**
		 * The guild's current display name.
		 */
		name: string;
		/**
		 * Discord CDN URL for the guild icon, or null for a guild without an icon.
		 */
		iconUrl: string | null;
		/**
		 * Whether the retained guild is currently available through the gateway.
		 */
		available: boolean;
	};

	/**
	 * Guild channels and retained threads serialized using Client's native JSON contract.
	 */
	channels: ChannelJSON[];

	/**
	 * Channels everyone in the guild can see.
	 */
	publicChannelIds: string[];

	/**
	 * Channels where Repaint can delete other senders' messages.
	 */
	manageableChannelIds: string[];

	/**
	 * Guild roles serialized using Client's native JSON contract.
	 */
	roles: RoleJSON[];

	/**
	 * ISO timestamp recorded when the worker serialized this response.
	 */
	updatedAt: string;
}

/**
 * Identity required before returning protected guild data or performing a mutation.
 */
export interface GuildRequest {
	/**
	 * The guild whose cache or configuration should be accessed.
	 */
	guildId: string;

	/**
	 * Authenticated Discord user ID supplied by the trusted dashboard backend.
	 * The bot verifies this user's guild membership and configured access.
	 */
	actor: string;
}

/**
 * A configuration document that consumers validate before editing or persisting.
 */
export interface ConfigDocument {
	/**
	 * The complete serialized configuration, untrusted until GuildConfigSchema validates it.
	 */
	config: unknown;

	/**
	 * SHA-256 of the saved document used to reject stale browser drafts.
	 */
	revision: string;
}

/**
 * Whether the bot has a guild the user can pick in the server selector.
 */
export interface DashboardGuildAvailability {
	id: string;
	available: boolean;

	/**
	 * Whether the guild moved from v1.
	 */
	isFromV1: boolean;
}

/**
 * What a user may do in a guild's dashboard.
 */
export interface DashboardGuildAccess {
	allowed: boolean;
	canModerate: boolean;
	canManageAccess: boolean;

	/**
	 * The commands whose v1 permissions must be synced before Repaint does anything in the server,
	 * or null when it isn't locked.
	 */
	lockedCommands: string[] | null;

	/**
	 * The server as Discord names it, when the user's access comes from developer mode, or null.
	 * They may not be in it, so the dashboard can't name it itself.
	 */
	developer: { name: string; icon: string | null } | null;
}

/**
 * A guild a developer can open in developer mode.
 */
export interface DashboardDeveloperGuild {
	id: string;
	name: string;
	icon: string | null;
	available: boolean;
}

/**
 * A v1 command's saved permissions, for syncing before the server unlocks.
 */
export interface DashboardSavedCommand {
	id: string;
	name: string;
	permissions: { id: string; type: number; permission: boolean }[];
}

/**
 * A webhook the bot made or reused for a log channel.
 */
export interface DashboardWebhook {
	channel_id: string;
	url: string;
}

/**
 * The guild's config as the settings pages load it, with what they need around it.
 */
export type DashboardConfigView = ConfigDocument & {
	plan: DashboardPlan;
	hasOpenAI: boolean;
	hasAccountKey: boolean;
	readsStatuses: boolean;
	unreadStatuses?: number;
};
