import { API } from "@discordjs/core";
import { Presence } from "@repaint/discord-core";
import {
	PendingStatus,
	DROPPED_DAYS,
	DROPPED_KEPT_SECONDS,
	STATUS_CHANGED,
	STATUS_FRESH_MS,
	STATUS_REFRESH_MS,
	droppedStatusesKey,
	statusRelayKey,
	statusServersKey,
	HeldStatuses
} from "@lib/detection/Statuses.js";
import { statusValue } from "@lib/detection/Profiles.js";
import { isDiscordNotFoundError, captureError } from "@lib/Utils.js";
import { env } from "@root/Env.js";
import { client, gatewayRedis } from "@root/Runtime.js";
import { ConfigManager } from "@config/ConfigManager.js";
import { GuildConfig } from "@config/GuildConfig.js";
import { Turns } from "@lib/detection/AccountScans.js";
import { AccountManager } from "@lib/detection/managers/AccountManager.js";
import { ContentAnalysisManager } from "@lib/detection/managers/ContentAnalysisManager.js";
import { DetectionManager } from "@lib/detection/managers/DetectionManager.js";

/**
 * How many statuses are compared at once.
 */
const COMPARED_AT_ONCE = 4;

/**
 * How many statuses wait to be compared.
 */
const COMPARED_WAITING = 500;

/**
 * How many statuses wait for their member to be looked up.
 */
const MAX_LOOKUPS = 1_000;

/**
 * Discord's custom status activity.
 */
const CUSTOM_ACTIVITY = 4;

/**
 * A day, in milliseconds.
 */
const DAY_MS = 86_400_000;

/**
 * Reads members' custom statuses, which the gateway relay passes on only where a server reads
 * them. A status is read once it has held a minute, compared with the member's fingerprint, and
 * scanned as text. Statuses left unread are counted by the day.
 */
export class StatusManager {
	/**
	 * Statuses waiting out their minute.
	 */
	private static readonly _held = new HeldStatuses();

	/**
	 * Statuses waiting for their member to be looked up, by server and member.
	 */
	private static readonly _lookups = new Map<string, PendingStatus>();

	/**
	 * Statuses left unread since last counted, by server.
	 */
	private static _unread = new Map<string, number>();

	/**
	 * The servers last said to read statuses.
	 */
	private static _listed = new Set<string>();

	/**
	 * When the servers were last said.
	 */
	private static _saidAt = 0;

	/**
	 * Statuses being compared.
	 */
	private static readonly _compared = new Turns<PendingStatus>(
		{ running: COMPARED_AT_ONCE, waiting: COMPARED_WAITING },
		(_, newer) => newer,
		status => StatusManager.read(status),
		(error, { guildId }) =>
			captureError(error, "Could not read a member's custom status.", {
				guild_id: guildId
			})
	);

	/**
	 * Holds a member's new status to be read once it has held a minute.
	 *
	 * @param presence The presence, cut down to the status.
	 */
	public static presenceChanged(presence: Presence): void {
		if (!ConfigManager.global.detection.statuses) return;

		const { guildId, userId } = presence;
		const key = `${guildId}:${userId}`;
		const activity = presence.activities.find(entry => entry.type === CUSTOM_ACTIVITY);
		const value = activity ? statusValue(activity.state, activity.emoji) : "";

		// What waited for this member's earlier status is done with.
		if (StatusManager._lookups.get(key)?.value !== value) StatusManager._lookups.delete(key);

		if (!activity || !value) {
			StatusManager._held.remove(guildId, userId);
			return;
		}

		const isHeld = StatusManager._held.add(
			{ guildId, memberId: userId, value, isChange: activity.id === STATUS_CHANGED },
			Date.now()
		);

		if (!isHeld) StatusManager._leaveUnread(guildId);
	}

	/**
	 * Forgets a member who left.
	 *
	 * @param guildId The server.
	 * @param userId The member.
	 */
	public static memberLeft(guildId: string, userId: string): void {
		StatusManager._held.remove(guildId, userId);
		StatusManager._lookups.delete(`${guildId}:${userId}`);
	}

	/**
	 * Says which servers read statuses, compares those that held their minute, and looks up
	 * members. Called every second.
	 *
	 * @returns A promise that resolves once the step is done.
	 */
	public static async tick(): Promise<void> {
		if (!ConfigManager.global.detection.statuses) return;

		const now = Date.now();

		if (now - StatusManager._saidAt >= STATUS_REFRESH_MS) {
			StatusManager._saidAt = now;
			await StatusManager.say();
		}

		const room = COMPARED_WAITING - StatusManager._compared.size.waiting;

		for (const status of StatusManager._held.due(now, room))
			StatusManager._compared.add(`${status.guildId}:${status.memberId}`, status);

		await StatusManager._lookUp();
	}

	/**
	 * Compares a status with the member's fingerprint. A member's first status is only recorded,
	 * unless it's known to have changed from another.
	 *
	 * @param status The status.
	 * @returns A promise that resolves once it's compared.
	 */
	public static async read(status: PendingStatus): Promise<void> {
		const hasher = AccountManager.hasher;
		const config = await ConfigManager.getGuildConfig(status.guildId);

		if (!hasher || !StatusManager._reads(config)) return;

		const { guildId, memberId, value } = status;
		const hash = hasher.hash(guildId, value);
		const kept = await AccountManager.store.read(guildId, memberId, hasher.keyId);
		const before = kept?.custom_status;

		if (before === hash) return;

		if (before === undefined && !status.isChange) {
			await StatusManager._keep(config, status, hash);
			return;
		}

		if (client.state.members.get(`${guildId}:${memberId}`)) {
			await StatusManager._finish(config, status);
			return;
		}

		const key = `${guildId}:${memberId}`;

		if (!StatusManager._lookups.has(key) && StatusManager._lookups.size >= MAX_LOOKUPS)
			StatusManager._leaveUnread(guildId);
		else StatusManager._lookups.set(key, status);
	}

	/**
	 * Stops reading, counting what waited as unread.
	 *
	 * @returns A promise that resolves once it's counted.
	 */
	public static async stop(): Promise<void> {
		// Shutdown also runs when starting failed, possibly before the global config loaded.
		if (!ConfigManager.global?.detection.statuses) return;

		for (const { guildId } of [
			...StatusManager._held.drain(),
			...StatusManager._compared.drain(),
			...StatusManager._lookups.values()
		])
			StatusManager._leaveUnread(guildId);

		StatusManager._lookups.clear();

		const unread = StatusManager._unread;

		if (!unread.size) return;

		const pipeline = gatewayRedis.pipeline();

		countUnread(pipeline, unread, Date.now());
		await pipeline.exec();
		StatusManager._unread = new Map();
	}

	/**
	 * Says which servers read statuses, so the relay passes them on, and counts what was unread.
	 *
	 * @returns A promise that resolves once it's said.
	 */
	public static async say(): Promise<void> {
		const reading = new Set<string>();

		for (const guildId of client.state.guilds.keys())
			if (StatusManager._reads(await ConfigManager.getGuildConfig(guildId)))
				reading.add(guildId);

		const key = statusServersKey(env.GATEWAY_NAMESPACE);
		const now = Date.now();
		const gone = [...StatusManager._listed].filter(guildId => !reading.has(guildId));
		const unread = StatusManager._unread;

		StatusManager._unread = new Map();

		try {
			const pipeline = gatewayRedis.pipeline();

			if (reading.size)
				pipeline.zadd(key, ...[...reading].flatMap(guildId => [now, guildId]));
			if (gone.length) pipeline.zrem(key, ...gone);

			// Servers whose bot process stopped saying them fall away.
			pipeline.zremrangebyscore(key, "-inf", now - STATUS_FRESH_MS);

			if (unread.size) countUnread(pipeline, unread, now);

			await pipeline.exec();
			StatusManager._listed = reading;
		} catch (error) {
			for (const [guildId, count] of unread)
				StatusManager._unread.set(
					guildId,
					(StatusManager._unread.get(guildId) ?? 0) + count
				);

			captureError(error, "Could not tell the relay which servers read statuses.", {
				component: "account_content"
			});
		}
	}

	/**
	 * Checks whether the relay is passing statuses on.
	 *
	 * @returns Whether it is.
	 */
	public static async isRelayAsking(): Promise<boolean> {
		if (!ConfigManager.global.detection.statuses) return false;

		return (await gatewayRedis.exists(statusRelayKey(env.GATEWAY_NAMESPACE))) === 1;
	}

	/**
	 * Counts a server's statuses left unread over the last two weeks.
	 *
	 * @param guildId The server.
	 * @returns How many.
	 */
	public static async unreadStatuses(guildId: string): Promise<number> {
		const now = Date.now();
		const pipeline = gatewayRedis.pipeline();

		for (let back = 0; back < DROPPED_DAYS; back++)
			pipeline.hget(
				droppedStatusesKey(env.GATEWAY_NAMESPACE, utcDay(now - back * DAY_MS)),
				guildId
			);

		const replies = (await pipeline.exec()) ?? [];

		return replies.reduce((total, [, count]) => total + Number(count ?? 0), 0);
	}

	/**
	 * Looks up the members of statuses that wait, within the instance's Discord requests.
	 *
	 * @returns A promise that resolves once the requests free now are used.
	 */
	private static async _lookUp(): Promise<void> {
		for (const [key, status] of StatusManager._lookups) {
			if (!(await AccountManager.takeRequest())) return;

			StatusManager._lookups.delete(key);

			try {
				await StatusManager._finish(
					await ConfigManager.getGuildConfig(status.guildId),
					status
				);
			} catch (error) {
				captureError(error, "Could not read a member's custom status.", {
					guild_id: status.guildId
				});
				StatusManager._leaveUnread(status.guildId);
			}
		}
	}

	/**
	 * Keeps a changed status and scans it, unless the member is a bot or has a role scanning leaves
	 * out.
	 *
	 * @param config The server's configuration.
	 * @param status The status.
	 * @returns A promise that resolves once it's queued or passed over.
	 */
	private static async _finish(config: GuildConfig, status: PendingStatus): Promise<void> {
		const hasher = AccountManager.hasher;

		if (!hasher || !StatusManager._reads(config)) return;

		const { guildId, memberId, value } = status;
		const member = await findStatusMember(guildId, memberId);

		if (!member || member.isBot) return;

		await StatusManager._keep(config, status, hasher.hash(guildId, value));

		const immune = config.data.detection.content_analysis.immune_roles;

		if (immune.some(role => member.roles.includes(role))) return;

		await AccountManager.scan(config, {
			member: { id: memberId, roles: member.roles },
			surfaces: ["custom_status"],
			values: { custom_status: value }
		});
	}

	/**
	 * Keeps a member's status hash.
	 *
	 * @param config The server's configuration.
	 * @param status The status.
	 * @param hash Its hash.
	 * @returns A promise that resolves once it's kept.
	 */
	private static async _keep(
		config: GuildConfig,
		status: PendingStatus,
		hash: string
	): Promise<void> {
		const hasher = AccountManager.hasher;

		if (!hasher) return;

		const refusal = await AccountManager.store.keepStatus(
			DetectionManager.context(config),
			hasher.keyId,
			status.memberId,
			hash
		);

		AccountManager.forget(status.guildId, status.memberId);

		if (refusal) AccountManager.refused(config, refusal);
	}

	/**
	 * Checks whether a server reads statuses.
	 *
	 * @param config The server's configuration.
	 * @returns Whether it does.
	 */
	private static _reads(config: GuildConfig): boolean {
		return (
			ConfigManager.global.detection.statuses &&
			AccountManager.isReading(config) &&
			config.data.detection.account_content.surfaces.custom_status &&
			ContentAnalysisManager.readsProfiles(config)
		);
	}

	/**
	 * Counts a status left unread.
	 *
	 * @param guildId The server.
	 */
	private static _leaveUnread(guildId: string): void {
		StatusManager._unread.set(guildId, (StatusManager._unread.get(guildId) ?? 0) + 1);
	}
}

/**
 * Finds a member's roles and whether they're a bot, held or from Discord.
 *
 * @param guildId The server.
 * @param memberId The member.
 * @returns The member, or null where they left.
 */
async function findStatusMember(
	guildId: string,
	memberId: string
): Promise<{ roles: string[]; isBot: boolean } | null> {
	const held = client.state.members.get(`${guildId}:${memberId}`);

	if (held) return { roles: [...held.roles], isBot: held.user.bot };

	try {
		const member = await new API(client.rest).guilds.getMember(guildId, memberId);

		return { roles: member.roles, isBot: member.user.bot === true };
	} catch (error) {
		if (isDiscordNotFoundError(error)) return null;

		throw error;
	}
}

/**
 * Adds counts of unread statuses to the day's.
 *
 * @param pipeline The Redis pipeline.
 * @param unread The counts, by server.
 * @param now The time.
 */
function countUnread(
	pipeline: ReturnType<typeof gatewayRedis.pipeline>,
	unread: ReadonlyMap<string, number>,
	now: number
): void {
	const counts = droppedStatusesKey(env.GATEWAY_NAMESPACE, utcDay(now));

	for (const [guildId, count] of unread) pipeline.hincrby(counts, guildId, count);

	pipeline.expire(counts, DROPPED_KEPT_SECONDS);
}

/**
 * Gets a time's UTC day.
 *
 * @param at The time, in milliseconds.
 * @returns The day, such as "2026-12-04".
 */
function utcDay(at: number): string {
	return new Date(at).toISOString().slice(0, 10);
}
