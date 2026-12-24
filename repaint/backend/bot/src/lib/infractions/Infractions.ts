import {
	InfractionAction,
	Infraction,
	InfractionAction as InfractionActionValue,
	NewInfraction,
	DB,
	nextId
} from "@repaint/database";
import { Kysely } from "kysely";
import { Member, User } from "@repaint/discord-core";
import { Snowflake } from "@discordjs/core";
import { InfractionManagementNotification } from "@repaint/config";
import {
	GuildResponseKey,
	ResponseRenderVariables,
	TextResponseKey,
	createExecutorMemberVariables,
	createInfractionVariables
} from "@repaint/responses";
import { truncate } from "@lib/Utils.js";
import { client, database } from "@root/Runtime.js";
import { GuildConfig } from "@config/GuildConfig.js";
import { AuditActor } from "@lib/AuditLog.js";
import { BotErrorManager } from "@lib/BotErrors.js";
import { ThresholdBasis } from "@lib/infractions/Automatic.js";
import { EvidenceItem } from "@lib/infractions/EvidenceInput.js";
import { MediaEvidence } from "@lib/infractions/MediaEvidence.js";
import { MediaUpload } from "@lib/infractions/MediaUpload.js";

/**
 * The immune role list that protects members from each punishment.
 */
const IMMUNITY_KEYS: Partial<Record<InfractionActionValue, "warn" | "mute" | "kick" | "ban">> = {
	[InfractionAction.Warn]: "warn",
	[InfractionAction.Mute]: "mute",
	[InfractionAction.Kick]: "kick",
	[InfractionAction.Ban]: "ban"
};

/**
 * Checks whether a member's roles protect them from a punishment.
 *
 * @param target The member who would be punished.
 * @param action The punishment.
 * @param config The member's guild configuration.
 * @returns Whether the member has a role immune to the punishment or to every punishment.
 */
export function isImmune(
	target: Member,
	action: InfractionActionValue,
	config: GuildConfig
): boolean {
	const key = IMMUNITY_KEYS[action];
	if (!key) return false;

	const roles = config.data.infractions.immune_roles;

	return target.roles.some(
		roleId => roles.global.includes(roleId) || roles[key].includes(roleId)
	);
}

/**
 * Response keys used by automatic infractions.
 */
export const AutomaticInfractionResponses = {
	[InfractionAction.Warn]: {
		notification: "warn.user_notify",
		log: "logging.warn_done"
	},
	[InfractionAction.Mute]: {
		notification: "mute.user_notify",
		log: "logging.mute_done"
	},
	[InfractionAction.Kick]: {
		notification: "kick.user_notify",
		log: "logging.kick_done"
	},
	[InfractionAction.Ban]: {
		notification: "ban.user_notify",
		log: "logging.ban_done"
	}
} as const;

/**
 * Sources by which an infraction can be created.
 */
export const InfractionSource = {
	Manual: "Manual",
	Automatic: "Automatic",
	Native: "Native",
	Quick: "Quick"
} as const;

/**
 * A source by which an infraction was created.
 */
export type InfractionSource = (typeof InfractionSource)[keyof typeof InfractionSource];

/**
 * Maps infraction actions to their past tense forms for use in automatic punishment reasons.
 */
export const PastTenseInfractionAction: Record<InfractionAction, string> = {
	[InfractionAction.Warn]: "Warned",
	[InfractionAction.Mute]: "Muted",
	[InfractionAction.Unmute]: "Unmuted",
	[InfractionAction.Kick]: "Kicked",
	[InfractionAction.Ban]: "Banned",
	[InfractionAction.Unban]: "Unbanned"
};

/**
 * Maps infraction actions to their plural forms for use in threshold descriptions.
 */
export const PluralInfractionAction: Record<InfractionAction, string> = {
	[InfractionAction.Warn]: "Warnings",
	[InfractionAction.Mute]: "Mutes",
	[InfractionAction.Unmute]: "Unmutes",
	[InfractionAction.Kick]: "Kicks",
	[InfractionAction.Ban]: "Bans",
	[InfractionAction.Unban]: "Unbans"
};

/**
 * Resolves the users associated with an infraction from Client's cache or REST fallback.
 *
 * @param infraction The infraction whose target and executor should be resolved.
 * @returns The target and executor users, including cached guild-member data when available.
 */
export async function resolveInfractionUsers(
	infraction: Infraction
): Promise<ResolvedInfractionUsers> {
	const [targetUser, executorUser] = await Promise.all([
		client.fetchUser(infraction.target_id),
		client.fetchUser(infraction.executor_id)
	]);

	return {
		target: client.state.members.get(`${infraction.guild_id}:${targetUser.id}`) ?? targetUser,
		executor:
			client.state.members.get(`${infraction.guild_id}:${executorUser.id}`) ?? executorUser
	};
}

/**
 * Resolves a case-insensitive infraction action supplied by a command.
 *
 * @param value The action name to resolve.
 * @returns The canonical action, or null when the value is invalid.
 */
export function resolveInfractionAction(value: string): InfractionActionValue | null {
	const normalized = value.toLowerCase();
	return (
		Object.values(InfractionAction).find(action => action.toLowerCase() === normalized) ??
		null
	);
}

/**
 * Resolves a case-insensitive infraction source supplied by a command.
 *
 * @param value The source name to resolve.
 * @returns The canonical source, or null when the value is invalid.
 */
export function resolveInfractionSource(value: string): InfractionSource | null {
	const normalized = value.toLowerCase();
	return (
		Object.values(InfractionSource).find(source => source.toLowerCase() === normalized) ??
		null
	);
}

/** The response keys of the reasons Repaint writes in Discord's audit log. */
export type AuditLogResponseKey = Extract<
	GuildResponseKey & TextResponseKey,
	`audit_log.${string}`
>;

/** Each punishment's audit log reason. Warnings make no Discord change, so they have none. */
const PunishmentAuditLogKeys = {
	[InfractionAction.Ban]: "audit_log.ban",
	[InfractionAction.Kick]: "audit_log.kick",
	[InfractionAction.Mute]: "audit_log.mute",
	[InfractionAction.Unban]: "audit_log.unban",
	[InfractionAction.Unmute]: "audit_log.unmute"
} as const satisfies Partial<Record<InfractionAction, AuditLogResponseKey>>;

/**
 * Renders a reason for Discord's audit log from the server's template.
 *
 * @param config The guild configuration.
 * @param key The audit log response.
 * @param variables The response's variables.
 * @returns The reason, cut to Discord's 512 characters, or undefined when the server left it empty.
 * @remarks A broken template falls back to the default, so it never stops the action.
 */
export function renderAuditLogReason<Key extends AuditLogResponseKey>(
	config: GuildConfig,
	key: Key,
	variables: ResponseRenderVariables<Key>
): string | undefined {
	let result = config.renderText(key, variables);

	if (result.status === "invalid") {
		BotErrorManager.record({
			code: "invalid_response",
			guildId: config.id,
			responseKey: key,
			operation: "Render an audit log reason."
		});
		result = config.renderTextDefault(key, variables);
	}

	const reason = result.status === "ready" ? result.text.trim() : "";
	return reason ? truncate(reason, 512) : undefined;
}

/**
 * Formats an audit log reason for an infraction.
 *
 * @param config The guild configuration.
 * @param executor The member who executed the infraction.
 * @param infraction The infraction to format the reason for.
 * @returns The formatted audit log reason, or undefined when the server left it empty.
 */
export function formatAuditLogReason(
	config: GuildConfig,
	executor: Member,
	infraction: Infraction
): string | undefined {
	const key = PunishmentAuditLogKeys[infraction.action as keyof typeof PunishmentAuditLogKeys];
	if (!key) return undefined;

	return renderAuditLogReason(config, key, {
		...createInfractionVariables(infraction),
		...createExecutorMemberVariables(executor)
	});
}

/**
 * Data required to send an infraction-management notification.
 */
export interface InfractionManagementNotificationData<Key extends GuildResponseKey> {
	/**
	 * The response key to render.
	 */
	readonly key: Key;

	/**
	 * The guild configuration controlling the notification.
	 */
	readonly config: GuildConfig;

	/**
	 * The user receiving the notification.
	 */
	readonly targetId: string;

	/**
	 * The management action represented by the notification.
	 */
	readonly notification: InfractionManagementNotification;

	/**
	 * The variables passed to the response renderer.
	 */
	readonly variables: ResponseRenderVariables<Key>;
}

/**
 * Data required to render and deliver an infraction notification.
 */
export interface InfractionNotificationDeliveryData<Key extends GuildResponseKey> {
	/**
	 * The response key to render.
	 */
	readonly key: Key;

	/**
	 * The guild configuration used to render the notification.
	 */
	readonly config: GuildConfig;

	/**
	 * The user receiving the notification.
	 */
	readonly targetId: string;

	/**
	 * The variables passed to the response renderer.
	 */
	readonly variables: ResponseRenderVariables<Key>;
}

/**
 * Data required to issue an automatic infraction.
 */
export interface AutomaticInfractionData {
	/**
	 * The member receiving the punishment, or a user who isn't in the guild, who can only be banned.
	 */
	readonly target: Member | User;

	/**
	 * The punishment to apply.
	 */
	readonly action: keyof typeof AutomaticInfractionResponses;

	/**
	 * The reason stored with the infraction.
	 */
	readonly reason: string;

	/**
	 * What gave it, as the audit log names it: an automod rule, join protection, a threshold, or an
	 * AI Auto Moderation flow or the moderator who approved its action.
	 */
	readonly actor: AuditActor;

	/**
	 * The expiration date, or null for a permanent action.
	 */
	readonly expiresAt: Date | null;

	/**
	 * The target guild's configuration.
	 */
	readonly config: GuildConfig;

	/**
	 * The ID of the threshold that gave it, which stops it from reaching thresholds itself.
	 */
	readonly thresholdKey?: string | null;

	/**
	 * What that threshold counted, so removing one of those can undo this punishment.
	 */
	readonly thresholdBasis?: ThresholdBasis | null;

	/**
	 * The message history removed by a ban.
	 */
	readonly deleteMessageSeconds?: number;

	/**
	 * Whether this punishment originates directly from an automod rule.
	 */
	readonly automod?: boolean;

	/**
	 * Whether to message the member, overriding the guild's notification setting; null or
	 * omitted follows the guild setting.
	 */
	readonly notifyTarget?: boolean | null;

	/**
	 * Whether the actions after this punishment, from the punishments settings, run. Omitted, they
	 * run unless an automod rule gave it.
	 */
	readonly runActions?: boolean;
}

/**
 * Data required to process thresholds for a stored infraction.
 */
export interface InfractionThresholdProcessingData {
	/**
	 * Whose infraction may reach a threshold: a member, or a user who isn't in the guild, whom
	 * only a ban threshold reaches.
	 */
	readonly target: Member | User;

	/**
	 * The newly stored infraction.
	 */
	readonly infraction: Infraction;

	/**
	 * The target guild's configuration.
	 */
	readonly config: GuildConfig;

	/**
	 * Whether the original infraction came from automod.
	 */
	readonly automod?: boolean;
}

/**
 * Data required to apply the Discord action for an automatic infraction.
 */
export interface AutomaticInfractionExecutionData {
	/**
	 * The member receiving the action, or the user being banned when they aren't in the guild.
	 */
	readonly target: Member | User;

	/**
	 * The bot's guild member.
	 */
	readonly executor: Member;

	/**
	 * The automatic infraction being applied.
	 */
	readonly infraction: Infraction;

	/**
	 * The message history removed by a ban.
	 */
	readonly deleteMessageSeconds: number;

	/**
	 * The guild configuration, for the audit log reason.
	 */
	readonly config: GuildConfig;
}

/**
 * Users associated with a stored infraction.
 */
export interface ResolvedInfractionUsers {
	/**
	 * The member or user targeted by the infraction.
	 */
	readonly target: Member | User;

	/**
	 * The member or user who originally issued the infraction.
	 */
	readonly executor: Member | User;
}

/**
 * Data used to render one page of an infraction list.
 */
export interface InfractionListData {
	/**
	 * The guild whose infractions should be searched.
	 */
	readonly guildId: Snowflake;

	/**
	 * The user whose infractions should be searched.
	 */
	readonly target: User;

	/**
	 * The member who opened the list.
	 */
	readonly controller: Member;

	/**
	 * The action to include, or null to include every action.
	 */
	readonly action: InfractionActionValue | null;

	/**
	 * The source to include, or null to include every source.
	 */
	readonly source: InfractionSource | null;

	/**
	 * The moderator whose issued infractions should be included.
	 */
	readonly moderatorId: Snowflake | null;

	/**
	 * The requested one-based result page.
	 */
	readonly page: number;

	/**
	 * The guild configuration used to render the page.
	 */
	readonly config: GuildConfig;
}

/**
 * Data used to update an infraction expiration and its Discord punishment.
 */
export interface InfractionExpirationUpdateData {
	/**
	 * The infraction being updated.
	 */
	readonly infraction: Infraction;

	/**
	 * The new expiration, or null for a permanent infraction.
	 */
	readonly expiresAt: Date | null;

	/**
	 * The member who requested the update.
	 */
	readonly executor: Member;

	/**
	 * The optional Discord audit-log reason.
	 */
	readonly reason: string | null;

	/**
	 * The guild configuration, for the audit log reason used when none is given.
	 */
	readonly config: GuildConfig;
}

/**
 * The result of attempting to undo an infraction's Discord punishment.
 */
export type InfractionUndoResult = "undone" | "unsupported" | "replaced" | "member_left";

/**
 * State encoded into infraction pagination controls.
 */
export interface InfractionPaginationData {
	/**
	 * The user permitted to operate the controls.
	 */
	readonly controllerId: Snowflake;

	/**
	 * The user whose infractions are displayed.
	 */
	readonly targetId: Snowflake;

	/**
	 * The active action filter.
	 */
	readonly action: InfractionActionValue | null;

	/**
	 * The active source filter.
	 */
	readonly source: InfractionSource | null;

	/**
	 * The active moderator filter.
	 */
	readonly moderatorId: Snowflake | null;

	/**
	 * The currently displayed page.
	 */
	readonly page: number;

	/**
	 * The number of available pages.
	 */
	readonly totalPages: number;
}

/**
 * Data required to ban a user.
 */
export interface BanOptions {
	/**
	 * The user being banned. They don't have to be in the guild, so a ban can come before they
	 * join; pass their member when they are, so immunity and role hierarchy are checked.
	 */
	readonly target: Member | User;

	/**
	 * The member issuing the ban.
	 */
	readonly executor: Member;

	/**
	 * The requested ban duration.
	 */
	readonly expiration: string | null;

	/**
	 * The reason for the ban.
	 */
	readonly reason: string | null;

	/**
	 * The guild configuration controlling the ban.
	 */
	readonly config: GuildConfig;

	/**
	 * Who the audit log says gave it. The executor, unless something else stands for them, such as
	 * a custom command whose reason mustn't be kept.
	 */
	readonly actor?: AuditActor;

	/**
	 * Evidence to store with the infraction, which its log then shows.
	 */
	readonly evidence?: readonly EvidenceItem[];

	/**
	 * Files to save as evidence. The punishment never waits for them.
	 */
	readonly media?: MediaUpload;

	/**
	 * Starts a purge of the target's messages once they're punished. The punishment's log waits
	 * for it, so it shows the evidence the purge adds; the response doesn't.
	 */
	readonly purge?: () => Promise<readonly EvidenceItem[]>;
}

/**
 * Data required to kick a member.
 */
export interface KickOptions {
	/**
	 * The member being removed from the guild.
	 */
	readonly target: Member;

	/**
	 * The member issuing the kick.
	 */
	readonly executor: Member;

	/**
	 * The reason for the kick.
	 */
	readonly reason: string | null;

	/**
	 * The guild configuration controlling the kick.
	 */
	readonly config: GuildConfig;

	/**
	 * Who the audit log says gave it. The executor, unless something else stands for them, such as
	 * a custom command whose reason mustn't be kept.
	 */
	readonly actor?: AuditActor;

	/**
	 * Evidence to store with the infraction, which its log then shows.
	 */
	readonly evidence?: readonly EvidenceItem[];

	/**
	 * Files to save as evidence. The punishment never waits for them.
	 */
	readonly media?: MediaUpload;

	/**
	 * Starts a purge of the target's messages once they're punished. The punishment's log waits
	 * for it, so it shows the evidence the purge adds; the response doesn't.
	 */
	readonly purge?: () => Promise<readonly EvidenceItem[]>;
}

/**
 * Data required to mute a member.
 */
export interface MuteOptions {
	/**
	 * The member receiving the mute.
	 */
	readonly target: Member;

	/**
	 * The member issuing the mute.
	 */
	readonly executor: Member;

	/**
	 * The requested mute duration.
	 */
	readonly expiration: string | null;

	/**
	 * The reason for the mute.
	 */
	readonly reason: string | null;

	/**
	 * The guild configuration controlling the mute.
	 */
	readonly config: GuildConfig;

	/**
	 * Who the audit log says gave it. The executor, unless something else stands for them, such as
	 * a custom command whose reason mustn't be kept.
	 */
	readonly actor?: AuditActor;

	/**
	 * Evidence to store with the infraction, which its log then shows.
	 */
	readonly evidence?: readonly EvidenceItem[];

	/**
	 * Files to save as evidence. The punishment never waits for them.
	 */
	readonly media?: MediaUpload;

	/**
	 * Starts a purge of the target's messages once they're punished. The punishment's log waits
	 * for it, so it shows the evidence the purge adds; the response doesn't.
	 */
	readonly purge?: () => Promise<readonly EvidenceItem[]>;
}

/**
 * Data required to remove a user's ban.
 */
export interface UnbanOptions {
	/**
	 * The user whose ban should be removed.
	 */
	readonly target: User;

	/**
	 * The member removing the ban.
	 */
	readonly executor: Member;

	/**
	 * The reason for removing the ban.
	 */
	readonly reason: string | null;

	/**
	 * The guild configuration controlling the action.
	 */
	readonly config: GuildConfig;

	/**
	 * Who the audit log says gave it. The executor, unless something else stands for them, such as
	 * a custom command whose reason mustn't be kept.
	 */
	readonly actor?: AuditActor;

	/**
	 * Evidence to store with the infraction, which its log then shows.
	 */
	readonly evidence?: readonly EvidenceItem[];

	/**
	 * Files to save as evidence. The punishment never waits for them.
	 */
	readonly media?: MediaUpload;
}

/**
 * Data required to remove a member's mute.
 */
export interface UnmuteOptions {
	/**
	 * The member whose mute should be removed.
	 */
	readonly target: Member;

	/**
	 * The member removing the mute.
	 */
	readonly executor: Member;

	/**
	 * The reason for removing the mute.
	 */
	readonly reason: string | null;

	/**
	 * The guild configuration controlling the action.
	 */
	readonly config: GuildConfig;

	/**
	 * Who the audit log says gave it. The executor, unless something else stands for them, such as
	 * a custom command whose reason mustn't be kept.
	 */
	readonly actor?: AuditActor;

	/**
	 * Evidence to store with the infraction, which its log then shows.
	 */
	readonly evidence?: readonly EvidenceItem[];

	/**
	 * Files to save as evidence. The punishment never waits for them.
	 */
	readonly media?: MediaUpload;
}

/**
 * Data required to issue a warning.
 */
export interface WarnOptions {
	/**
	 * The member receiving the warning.
	 */
	readonly target: Member;

	/**
	 * The member issuing the warning.
	 */
	readonly executor: Member;

	/**
	 * The requested warning duration.
	 */
	readonly expiration: string | null;

	/**
	 * The reason for the warning.
	 */
	readonly reason: string | null;

	/**
	 * The guild configuration controlling the warning.
	 */
	readonly config: GuildConfig;

	/**
	 * Who the audit log says gave it. The executor, unless something else stands for them, such as
	 * a custom command whose reason mustn't be kept.
	 */
	readonly actor?: AuditActor;

	/**
	 * Evidence to store with the infraction, which its log then shows.
	 */
	readonly evidence?: readonly EvidenceItem[];

	/**
	 * Files to save as evidence. The punishment never waits for them.
	 */
	readonly media?: MediaUpload;

	/**
	 * Starts a purge of the target's messages once they're punished. The punishment's log waits
	 * for it, so it shows the evidence the purge adds; the response doesn't.
	 */
	readonly purge?: () => Promise<readonly EvidenceItem[]>;
}

export class InfractionManager {
	/**
	 * Stores an infraction in the database and returns the stored infraction.
	 *
	 * @param infraction The infraction to store.
	 * @returns The stored infraction.
	 * @throws If the infraction could not be stored.
	 */
	public static async storeInfraction(
		infraction: Omit<NewInfraction, "id">
	): Promise<Infraction> {
		return database.transaction().execute(async transaction => {
			const id = await nextId(transaction, infraction.guild_id, "Infraction");
			const stored = await transaction
				.insertInto("Infraction")
				.values({ ...infraction, id })
				.returningAll()
				.executeTakeFirstOrThrow();

			await scheduleMuteEnd(transaction, stored);
			return stored;
		});
	}

	/**
	 * Stores an infraction discovered through a Discord audit-log entry.
	 *
	 * @remarks The audit-log ID provides idempotency when Discord replays a gateway dispatch.
	 * @param auditLogId The Discord audit-log entry that described the action.
	 * @param infraction The infraction data derived from the entry.
	 * @returns The stored infraction, or null when the entry was already processed.
	 */
	public static async storeNativeInfraction(
		auditLogId: Snowflake,
		infraction: Omit<NewInfraction, "audit_log_id" | "id">
	): Promise<Infraction | null> {
		return database.transaction().execute(async transaction => {
			// A replayed entry skips the ID it was given, which only leaves a gap.
			const id = await nextId(transaction, infraction.guild_id, "Infraction");
			const stored = await transaction
				.insertInto("Infraction")
				.values({ ...infraction, id, audit_log_id: auditLogId })
				.onConflict(conflict => conflict.column("audit_log_id").doNothing())
				.returningAll()
				.executeTakeFirst();

			if (stored) await scheduleMuteEnd(transaction, stored);
			return stored ?? null;
		});
	}

	/**
	 * Deletes an infraction from the database.
	 *
	 * @param infraction The infraction to delete.
	 * @returns The deleted infraction, or undefined if the infraction was not found.
	 */
	public static async deleteInfraction(
		infraction: Pick<Infraction, "guild_id" | "id">
	): Promise<Infraction | undefined> {
		return InfractionManager.deleteGuildInfraction(infraction.guild_id, infraction.id);
	}

	/**
	 * Fetches an infraction belonging to one guild.
	 *
	 * @param guildId The guild that must own the infraction.
	 * @param id The infraction ID to fetch.
	 * @returns The infraction, or undefined when it does not exist in that guild.
	 */
	public static async getGuildInfraction(
		guildId: Snowflake,
		id: number
	): Promise<Infraction | undefined> {
		return database
			.selectFrom("Infraction")
			.selectAll()
			.where("guild_id", "=", guildId)
			.where("id", "=", id)
			.executeTakeFirst();
	}

	/**
	 * Gets the newest infraction a member issued in a guild.
	 *
	 * @param guildId The guild.
	 * @param executorId The member who issued it.
	 * @returns The infraction, or undefined when they haven't issued any there.
	 */
	public static async getLatestExecutorInfraction(
		guildId: Snowflake,
		executorId: Snowflake
	): Promise<Infraction | undefined> {
		return database
			.selectFrom("Infraction")
			.selectAll()
			.where("guild_id", "=", guildId)
			.where("executor_id", "=", executorId)
			.orderBy("created_at", "desc")
			.orderBy("id", "desc")
			.limit(1)
			.executeTakeFirst();
	}

	/**
	 * Updates an infraction's stored reason.
	 *
	 * @param guildId The guild that owns the infraction.
	 * @param id The infraction ID to update.
	 * @param reason The new reason.
	 * @returns The updated infraction, or undefined when it was not found.
	 */
	public static async updateInfractionReason(
		guildId: Snowflake,
		id: number,
		reason: string
	): Promise<Infraction | undefined> {
		return database
			.updateTable("Infraction")
			.set({ reason })
			.where("guild_id", "=", guildId)
			.where("id", "=", id)
			.returningAll()
			.executeTakeFirst();
	}

	/**
	 * Deletes an infraction. A temporary ban's scheduled unban is kept, so deleting its record
	 * never leaves the member banned for longer; undoing the ban cancels the unban instead.
	 *
	 * @param guildId The guild that owns the infraction.
	 * @param id The infraction ID to delete.
	 * @returns The deleted infraction, or undefined when it was not found.
	 */
	public static async deleteGuildInfraction(
		guildId: Snowflake,
		id: number
	): Promise<Infraction | undefined> {
		const [deleted] = await InfractionManager.deleteGuildInfractions(guildId, [id]);

		return deleted;
	}

	/**
	 * Counts a user's infractions in a guild.
	 *
	 * @param guildId The guild.
	 * @param targetId The user.
	 * @returns How many infractions the user has there.
	 */
	public static async countTargetInfractions(
		guildId: Snowflake,
		targetId: Snowflake
	): Promise<number> {
		const row = await database
			.selectFrom("Infraction")
			.select(eb => eb.fn.countAll<string>().as("count"))
			.where("guild_id", "=", guildId)
			.where("target_id", "=", targetId)
			.executeTakeFirstOrThrow();

		return Number(row.count);
	}

	/**
	 * Gets a user's infractions in a guild, newest or oldest first.
	 *
	 * @param data The guild, the user, which end to start from, and how many to take, or null
	 * for all of them.
	 * @returns The infractions, in the order asked for.
	 */
	public static async getTargetInfractions(data: {
		guildId: Snowflake;
		targetId: Snowflake;
		order: "latest" | "oldest";
		limit: number | null;
	}): Promise<Infraction[]> {
		const direction = data.order === "latest" ? "desc" : "asc";

		return database
			.selectFrom("Infraction")
			.selectAll()
			.where("guild_id", "=", data.guildId)
			.where("target_id", "=", data.targetId)
			.orderBy("created_at", direction)
			.orderBy("id", direction)
			.$if(data.limit !== null, query => query.limit(data.limit!))
			.execute();
	}

	/**
	 * Deletes several of a guild's infractions at once, with the files of their evidence.
	 * Scheduled unbans are kept, as with {@link InfractionManager.deleteGuildInfraction}.
	 *
	 * @param guildId The guild that owns the infractions.
	 * @param ids The infraction IDs to delete.
	 * @returns The infractions that were deleted.
	 */
	public static async deleteGuildInfractions(
		guildId: Snowflake,
		ids: readonly number[]
	): Promise<Infraction[]> {
		if (!ids.length) return [];

		const deleted = await database
			.deleteFrom("Infraction")
			.where("guild_id", "=", guildId)
			.where("id", "in", [...ids])
			.returningAll()
			.execute();

		void MediaEvidence.settle(
			guildId,
			deleted.map(infraction => infraction.id)
		);
		return deleted;
	}
}

/**
 * Schedules the end of a timed mute, so it's recorded, logged and followed by the Unmute's own
 * actions when Discord lifts the timeout, which Discord doesn't say it did.
 *
 * @param transaction The transaction storing the mute.
 * @param infraction The stored infraction. Anything but a timed mute schedules nothing.
 */
async function scheduleMuteEnd(transaction: Kysely<DB>, infraction: Infraction): Promise<void> {
	if (infraction.action !== InfractionAction.Mute || !infraction.expires_at) return;

	await transaction
		.insertInto("InfractionRemovalJob")
		.values({
			id: await nextId(transaction, infraction.guild_id, "InfractionRemovalJob"),
			guild_id: infraction.guild_id,
			target_id: infraction.target_id,
			expires_at: infraction.expires_at,
			infraction_id: infraction.id,
			infraction_action: InfractionAction.Mute
		})
		.execute();
}
