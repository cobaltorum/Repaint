import {
	AuditActorType,
	AuditEntry,
	DB,
	Infraction,
	InfractionAction,
	ModerationSource,
	NewAuditEntry,
	nextIds
} from "@repaint/database";
import {
	DASHBOARD_AUDIT_ACTIONS,
	DashboardAuditAction,
	DashboardAuditFilter,
	DashboardAuditReference
} from "@repaint/dashboard-contracts";
import { Kysely, SelectQueryBuilder } from "kysely";
import { TIERS, tierLimit } from "@repaint/config";
import { captureError } from "@lib/Utils.js";
import { database } from "@root/Runtime.js";
import { TierManager } from "@lib/Tiers.js";
import { countModeration } from "@lib/ModerationTotals.js";

/**
 * The records an entry can point to.
 */
const AUDIT_REFERENCES: ReadonlySet<string> = new Set<DashboardAuditReference>([
	"infraction",
	"case",
	"report",
	"ban_request"
]);

/**
 * The longest reason an entry keeps.
 */
const MAX_REASON_LENGTH = 1_024;

/**
 * The longest name or note an entry keeps.
 */
const MAX_NAME_LENGTH = 100;

/**
 * Which action records each kind of punishment.
 */
const PUNISHMENT_ACTIONS: Record<InfractionAction, DashboardAuditAction> = {
	[InfractionAction.Warn]: "warn",
	[InfractionAction.Mute]: "mute",
	[InfractionAction.Kick]: "kick",
	[InfractionAction.Ban]: "ban",
	[InfractionAction.Unmute]: "unmute",
	[InfractionAction.Unban]: "unban"
};

/**
 * What a note calls the record of each punishment.
 */
const PUNISHMENT_RECORDS: Record<InfractionAction, string> = {
	[InfractionAction.Warn]: "A warning",
	[InfractionAction.Mute]: "A mute",
	[InfractionAction.Kick]: "A kick",
	[InfractionAction.Ban]: "A ban",
	[InfractionAction.Unmute]: "An unmute",
	[InfractionAction.Unban]: "An unban"
};

/**
 * Who or what took an action.
 */
export interface AuditActor {
	/** What kind of actor. */
	readonly type: AuditActorType;

	/** The moderator, flow, or rule. */
	readonly id?: string | null;

	/** The flow's, rule's, or custom command's name. */
	readonly name?: string | null;

	/**
	 * Whether the reason given is left out, since it was built from a template that can quote a
	 * message, as a custom command's is.
	 */
	readonly isReasonHidden?: boolean;

	/** How the action counts in the daily totals, when the actor's type doesn't say. */
	readonly source?: ModerationSource;
}

/**
 * Something that was done.
 */
export interface AuditEvent {
	/** The server. */
	readonly guildId: string;

	/** What was done. */
	readonly action: DashboardAuditAction;

	/** Who or what did it. */
	readonly actor: AuditActor;

	/** The member or user it was done to. */
	readonly targetId?: string | null;

	/** The channel it was done in. */
	readonly channelId?: string | null;

	/** The record it's about. */
	readonly reference?: { readonly type: DashboardAuditReference; readonly id: number };

	/** A reason a moderator or the settings gave, never one built from a message. */
	readonly reason?: string | null;

	/** How many messages, channels, or records it covered. */
	readonly count?: number | null;

	/** When what it did ends. */
	readonly until?: Date | null;

	/** A few words of Repaint's own that the action doesn't say. */
	readonly note?: string | null;
}

/**
 * Something that was done, and when.
 */
export interface RecordedEvent {
	/** What was done. */
	readonly event: AuditEvent;

	/** When. */
	readonly at: Date;
}

/**
 * A person who acted.
 *
 * @param id The moderator.
 * @returns The actor.
 */
export function byModerator(id: string): AuditActor {
	return { type: AuditActorType.Moderator, id };
}

/**
 * A timer or a rule of Repaint's own.
 */
export const BY_REPAINT: AuditActor = { type: AuditActorType.Repaint };

/**
 * Who acted through a command or a timer: Repaint, when its own member stands in, or the moderator.
 *
 * @param executorId Who ran it.
 * @param botId Repaint's own ID.
 * @returns The actor.
 */
export function byExecutor(executorId: string, botId: string): AuditActor {
	return executorId === botId ? BY_REPAINT : byModerator(executorId);
}

/**
 * Names who decided one of AI Auto Moderation's actions: the moderator who approved it, or its
 * flow.
 *
 * @param action Who decided it.
 * @param flow The case's flow, as it was named then.
 * @returns The actor.
 */
export function decidedBy(
	action: { readonly decided_by_type: string; readonly decided_by_id: string | null },
	flow: { readonly flow_id: string; readonly flow_name: string }
): AuditActor {
	if (action.decided_by_type === AuditActorType.Moderator && action.decided_by_id)
		return byModerator(action.decided_by_id);

	return { type: AuditActorType.Flow, id: flow.flow_id, name: flow.flow_name };
}

/**
 * Describes giving or lifting a punishment.
 *
 * @param infraction The punishment's record.
 * @param actor Who or what gave it.
 * @returns The event.
 */
export function infractionEvent(
	infraction: Pick<
		Infraction,
		"id" | "guild_id" | "target_id" | "action" | "reason" | "expires_at"
	>,
	actor: AuditActor
): AuditEvent {
	return {
		guildId: infraction.guild_id,
		action: PUNISHMENT_ACTIONS[infraction.action],
		actor,
		targetId: infraction.target_id,
		reference: { type: "infraction", id: infraction.id },
		reason: actor.isReasonHidden ? null : infraction.reason,
		until: infraction.expires_at
	};
}

/**
 * Describes deleting a punishment's record.
 *
 * @param infraction The record.
 * @param actor Who deleted it.
 * @param wasLifted Whether deleting it also lifted the punishment.
 * @param reason Why it was deleted, as whoever deleted it said.
 * @returns The event.
 */
export function deletedInfractionEvent(
	infraction: Parameters<typeof infractionEvent>[0],
	actor: AuditActor,
	wasLifted: boolean,
	reason: string | null
): AuditEvent {
	const named = PUNISHMENT_RECORDS[infraction.action];
	const goesOn =
		infraction.action === InfractionAction.Mute || infraction.action === InfractionAction.Ban;

	return {
		...infractionEvent(infraction, actor),
		action: "infraction_deleted",
		reason,
		until: null,
		note: wasLifted && goesOn ? `${named}, which was lifted` : named
	};
}

/**
 * Builds the record of something done at a time.
 *
 * @param event What was done.
 * @param at When.
 * @returns The record.
 */
export function buildAuditEntry(event: AuditEvent, at: Date): Omit<NewAuditEntry, "id"> {
	return {
		guild_id: event.guildId,
		at,
		kind: DASHBOARD_AUDIT_ACTIONS[event.action],
		action: event.action,
		actor_type: event.actor.type,
		actor_id: event.actor.id ?? null,
		actor_name: clip(event.actor.name, MAX_NAME_LENGTH),
		target_id: event.targetId ?? null,
		channel_id: event.channelId ?? null,
		reference_type: event.reference?.type ?? null,
		reference_id: event.reference?.id ?? null,
		reason: clip(event.reason, MAX_REASON_LENGTH),
		count: event.count ?? null,
		until: event.until ?? null,
		note: clip(event.note, MAX_NAME_LENGTH)
	};
}

/**
 * Writes entries, numbering each server's in the order given.
 *
 * @param database The database.
 * @param entries The entries.
 * @returns A promise that resolves once they're written.
 */
export async function insertAuditEntries(
	database: Kysely<DB>,
	entries: readonly Omit<NewAuditEntry, "id">[]
): Promise<void> {
	await database.transaction().execute(async transaction => {
		const numbered: NewAuditEntry[] = [];

		for (const [guildId, own] of Map.groupBy(entries, entry => entry.guild_id)) {
			const ids = await nextIds(transaction, guildId, "AuditEntry", own.length);

			for (const [index, entry] of own.entries())
				numbered.push({ ...entry, id: ids[index]! });
		}

		await transaction.insertInto("AuditEntry").values(numbered).execute();
	});
}

/**
 * Removes a batch of entries from before a time.
 *
 * @param database The database.
 * @param cutoff The time.
 * @param keptGuilds The servers on a plan that keeps entries longer, which are left alone, or null
 * when there are none.
 * @param limit The most to remove.
 * @returns How many were removed.
 */
export async function deleteAuditEntries(
	database: Kysely<DB>,
	cutoff: Date,
	keptGuilds: SelectQueryBuilder<DB, "TierGrant", { guild_id: string }> | null,
	limit: number
): Promise<number> {
	let past = database
		.selectFrom("AuditEntry")
		.select(["guild_id", "id"])
		.where("at", "<=", cutoff);

	if (keptGuilds) past = past.where("guild_id", "not in", keptGuilds);

	const batch = past.limit(limit).$asTuple("guild_id", "id");
	const result = await database
		.deleteFrom("AuditEntry")
		.where(eb => eb.refTuple("guild_id", "id"), "in", batch)
		.executeTakeFirst();

	return Number(result.numDeletedRows);
}

/**
 * Lists a page of a server's entries that match a filter, the newest first.
 *
 * @param database The database.
 * @param guildId The server.
 * @param filter Which entries.
 * @param cutoff Entries from before this are past what the server's plan keeps.
 * @param wanted The page and how many entries a page holds.
 * @returns The page's entries, how many match, and the page, which is the last one when the one
 * asked for is past it.
 */
export async function listAuditEntries(
	database: Kysely<DB>,
	guildId: string,
	filter: DashboardAuditFilter,
	cutoff: Date,
	wanted: { readonly page: number; readonly size: number }
): Promise<{ rows: AuditEntry[]; total: number; page: number }> {
	const found = matchingAuditEntries(database, guildId, filter, cutoff);
	const counted = await found
		.select(eb => eb.fn.countAll<string>().as("count"))
		.executeTakeFirstOrThrow();
	const total = Number(counted.count);
	const page = Math.min(wanted.page, Math.max(1, Math.ceil(total / wanted.size)));
	const rows = await found
		.selectAll()
		.orderBy("at", "desc")
		.orderBy("id", "desc")
		.limit(wanted.size)
		.offset((page - 1) * wanted.size)
		.execute();

	return { rows, total, page };
}

/**
 * Lists a server's newest entries for actions no person took, still kept.
 *
 * @param database The database.
 * @param guildId The server.
 * @param cutoff Entries from before this are past what the server's plan keeps.
 * @param limit The most to list.
 * @returns The entries, the newest first.
 */
export function listAutomaticEntries(
	database: Kysely<DB>,
	guildId: string,
	cutoff: Date,
	limit: number
): Promise<AuditEntry[]> {
	return matchingAuditEntries(database, guildId, {}, cutoff)
		.selectAll()
		.where("actor_type", "!=", AuditActorType.Moderator)
		.orderBy("at", "desc")
		.orderBy("id", "desc")
		.limit(limit)
		.execute();
}

/**
 * Checks that a stored action is one this version knows.
 *
 * @param action The stored action.
 * @returns Whether it's known.
 */
export function isAuditAction(action: string): action is DashboardAuditAction {
	return Object.hasOwn(DASHBOARD_AUDIT_ACTIONS, action);
}

/**
 * Checks that a stored reference names a record this version knows.
 *
 * @param type The stored type.
 * @returns Whether it's known.
 */
export function isAuditReference(type: string): type is DashboardAuditReference {
	return AUDIT_REFERENCES.has(type);
}

/**
 * Selects a server's entries that match a filter and are still kept, unordered and unpaged.
 *
 * @param database The database.
 * @param guildId The server.
 * @param filter Which entries.
 * @param cutoff Entries from before this are past what the server's plan keeps.
 * @returns The matching entries.
 */
function matchingAuditEntries(
	database: Kysely<DB>,
	guildId: string,
	filter: DashboardAuditFilter,
	cutoff: Date
): SelectQueryBuilder<DB, "AuditEntry", object> {
	const { kind, actorType, moderatorId, memberId, from, before } = filter;
	const earliest = from === undefined ? cutoff : new Date(Math.max(from, cutoff.getTime()));

	let query = database
		.selectFrom("AuditEntry")
		.where("guild_id", "=", guildId)
		.where("at", ">=", earliest);

	if (kind) query = query.where("kind", "=", kind);
	if (actorType) query = query.where("actor_type", "=", actorType);
	if (moderatorId)
		query = query
			.where("actor_type", "=", AuditActorType.Moderator)
			.where("actor_id", "=", moderatorId);
	if (memberId) query = query.where("target_id", "=", memberId);
	if (before !== undefined) query = query.where("at", "<", new Date(before));

	return query;
}

/**
 * Shortens text that's too long to keep whole.
 *
 * @param text The text.
 * @param length The longest it may be.
 * @returns The text, or null for none.
 */
function clip(text: string | null | undefined, length: number): string | null {
	if (!text) return null;

	return text.length > length ? `${text.slice(0, length - 1)}…` : text;
}

/**
 * The most entries one write takes.
 */
const WRITE_BATCH = 100;

/**
 * The most entries that wait to be written, which bounds memory while the database is slow.
 */
const MAX_WAITING_ENTRIES = 10_000;

/**
 * How many entries one delete removes.
 */
const CLEANUP_BATCH = 1_000;

/**
 * The most deletes one cleanup runs for each plan.
 */
const MAX_CLEANUP_BATCHES = 100;

/**
 * Records what Repaint and moderators do in each server's audit log, and counts it in the daily
 * totals the Statistics page shows. Whatever calls it has already done what it records: recording
 * only queues the entry, and one write runs at a time, taking what has gathered meanwhile, so a
 * raid's many entries take few writes. A failed write is reported apart, and never reaches what was
 * recorded. Entries that can't be written are lost, as are those still
 * waiting if the bot is killed; a normal shutdown writes them first.
 */
export class AuditLog {
	/**
	 * What waits to be written, the oldest first.
	 */
	private static readonly _waiting: RecordedEvent[] = [];

	/**
	 * The writing under way, which ends once nothing waits.
	 */
	private static _writing: Promise<void> | null = null;

	/**
	 * How many entries there was no room for since that was last reported.
	 */
	private static _dropped = 0;

	/**
	 * Records something that was done.
	 *
	 * @param event What was done.
	 */
	public static record(event: AuditEvent): void {
		if (this._waiting.length >= MAX_WAITING_ENTRIES) {
			this._dropped += 1;
			return;
		}

		this._waiting.push({ event, at: new Date() });
		this._writing ??= this._write();
	}

	/**
	 * Waits until nothing waits to be written, as a shutdown does.
	 *
	 * @returns A promise that resolves once everything recorded is written or reported.
	 */
	public static flush(): Promise<void> {
		return this._writing ?? Promise.resolve();
	}

	/**
	 * Removes entries older than each server's plan keeps. Each plan gets a pass over entries past its
	 * retention, which leaves servers on higher plans alone.
	 *
	 * @returns A promise that resolves once they're removed.
	 */
	public static async cleanup(): Promise<void> {
		const highest = TIERS[TIERS.length - 1];

		for (const tier of TIERS) {
			const retentionMs = tierLimit("audit_log_retention_days", tier.id) * 86_400_000;
			const cutoff = new Date(Date.now() - retentionMs);
			const kept = tier.id === highest?.id ? null : TierManager.guildsAbove(tier.id);

			for (let batch = 0; batch < MAX_CLEANUP_BATCHES; batch++) {
				const removed = await deleteAuditEntries(database, cutoff, kept, CLEANUP_BATCH);

				if (removed < CLEANUP_BATCH) break;
			}
		}
	}

	/**
	 * Writes what waits, a batch at a time, until nothing does.
	 *
	 * @returns A promise that resolves once nothing waits.
	 */
	private static async _write(): Promise<void> {
		// Lets what's recorded together be written together.
		await Promise.resolve();

		while (this._waiting.length) {
			const batch = this._waiting.splice(0, WRITE_BATCH);

			try {
				await insertAuditEntries(
					database,
					batch.map(({ event, at }) => buildAuditEntry(event, at))
				);
			} catch (error) {
				captureError(error, "Could not record actions in the audit log.", {
					entries: batch.length
				});
			}

			try {
				await countModeration(database, batch);
			} catch (error) {
				captureError(error, "Could not count actions in the daily totals.", {
					entries: batch.length
				});
			}
		}

		if (this._dropped) {
			captureError(
				new Error("The audit log had no room for some entries."),
				"Could not record actions in the audit log.",
				{ entries: this._dropped }
			);
			this._dropped = 0;
		}

		this._writing = null;
	}
}
