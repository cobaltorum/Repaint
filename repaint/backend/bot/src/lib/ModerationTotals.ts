import { AuditActorType, DB, ModerationSource, NewModerationDay } from "@repaint/database";
import { DashboardAuditAction, DashboardModerationAction } from "@repaint/dashboard-contracts";
import { Kysely } from "kysely";
import { ConfigManager } from "@config/ConfigManager.js";
import { AuditActor, RecordedEvent } from "@lib/AuditLog.js";
import { utcDayOf } from "@lib/detection/Totals.js";

/**
 * What each audit log action counts as. One that's missing isn't counted.
 */
const COUNTED_ACTIONS: Partial<Record<DashboardAuditAction, DashboardModerationAction>> = {
	warn: "warn",
	mute: "mute",
	kick: "kick",
	ban: "ban",
	unmute: "unmute",
	unban: "unban",
	infraction_deleted: "infraction_deleted",
	infractions_cleared: "infraction_deleted",
	punishment_undone: "infraction_deleted",
	report_resolved: "report_resolved",
	report_disregarded: "report_disregarded",
	ban_request_accepted: "ban_request_accepted",
	ban_request_denied: "ban_request_denied",
	ban_request_disregarded: "ban_request_disregarded"
};

/**
 * Adds what was done to its servers' daily totals. A server that keeps no daily figures isn't
 * counted.
 *
 * @param database The database.
 * @param recorded What was done, and when.
 * @returns A promise that resolves once it's counted.
 */
export async function countModeration(
	database: Kysely<DB>,
	recorded: readonly RecordedEvent[]
): Promise<void> {
	const totals = new Map<string, NewModerationDay>();

	for (const { event, at } of recorded) {
		const action = COUNTED_ACTIONS[event.action];
		if (!action) continue;

		const source = sourceOf(event.actor);
		const row = {
			guild_id: event.guildId,
			day: utcDayOf(at),
			moderator_id: source === ModerationSource.Automatic ? "" : (event.actor.id ?? ""),
			action,
			source,
			// Clearing a member's infractions is one event for all of them.
			count: event.action === "infractions_cleared" ? (event.count ?? 1) : 1
		};
		const key = [row.guild_id, row.day, row.moderator_id, action, source].join(":");
		const counted = totals.get(key);

		if (counted) counted.count += row.count;
		else totals.set(key, row);
	}

	const kept = new Set<string>();

	for (const guildId of new Set([...totals.values()].map(row => row.guild_id))) {
		const config = await ConfigManager.getGuildConfig(guildId);

		if (config.data.detection.statistics_days > 0) kept.add(guildId);
	}

	// In one order everywhere, so two workers counting at once can't deadlock.
	const rows = [...totals]
		.filter(([, row]) => kept.has(row.guild_id))
		.sort(([first], [second]) => (first < second ? -1 : 1))
		.map(([, row]) => row);

	if (!rows.length) return;

	await database
		.insertInto("ModerationDay")
		.values(rows)
		.onConflict(conflict =>
			conflict
				.columns(["guild_id", "day", "moderator_id", "action", "source"])
				.doUpdateSet(eb => ({
					count: eb("ModerationDay.count", "+", eb.ref("excluded.count"))
				}))
		)
		.execute();
}

/**
 * Deletes a server's moderation totals before a day.
 *
 * @param database The database or transaction.
 * @param guildId The server.
 * @param keptFrom The first day kept.
 * @returns How many rows went.
 */
export async function deleteModerationDays(
	database: Kysely<DB>,
	guildId: string,
	keptFrom: string
): Promise<number> {
	const result = await database
		.deleteFrom("ModerationDay")
		.where("guild_id", "=", guildId)
		.where("day", "<", keptFrom)
		.executeTakeFirst();

	return Number(result.numDeletedRows);
}

/**
 * Finds how an action came about.
 *
 * @param actor Who or what took it.
 * @returns How it counts.
 */
function sourceOf(actor: AuditActor): ModerationSource {
	if (actor.source) return actor.source;

	return actor.type === AuditActorType.Moderator
		? ModerationSource.Moderator
		: ModerationSource.Automatic;
}
