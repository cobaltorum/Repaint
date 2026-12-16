import {
	DashboardEvidence,
	rpcRequestDeleteEvidence,
	rpcRequestEvidence
} from "@repaint/dashboard-contracts";
import { InfractionEvidence } from "@repaint/database";
import { Member } from "@repaint/discord-core";
import { RequestOutput, ResponseInput } from "@repaint/rpc";
import { client, database } from "@root/Runtime.js";
import { CaseLookups } from "@lib/detection/CaseBrowser.js";
import { createLookups } from "@lib/detection/managers/Dashboard.js";
import { DashboardContext, DashboardError } from "@lib/Dashboard.js";
import { isDiscordNotFoundError } from "@lib/Utils.js";
import { EvidenceManager } from "@lib/infractions/Evidence.js";

/**
 * How many pieces of evidence a page of the Evidence page lists.
 */
const EVIDENCE_PAGE_SIZE = 50;

/**
 * Describes one piece of evidence for the dashboard.
 *
 * @param lookups Names, as the viewer may be told them.
 * @param row The evidence.
 * @returns The evidence.
 */
async function describeEvidence(
	lookups: CaseLookups,
	row: InfractionEvidence
): Promise<DashboardEvidence> {
	return {
		id: row.id,
		kind: row.kind,
		content: row.content,
		files: row.attachment_ids.length,
		by: await lookups.person(row.author_id),
		at: row.created_at.getTime()
	};
}

/**
 * Reads the evidence of several infractions, for the member record's infractions.
 *
 * @param lookups Names, as the viewer may be told them.
 * @param guildId The server.
 * @param infractionIds The infractions.
 * @returns Each infraction's evidence, the oldest first. Infractions without any are left out.
 */
export async function readInfractionEvidence(
	lookups: CaseLookups,
	guildId: string,
	infractionIds: readonly number[]
): Promise<Map<number, DashboardEvidence[]>> {
	if (!infractionIds.length) return new Map();

	const rows = await database
		.selectFrom("InfractionEvidence")
		.selectAll()
		.where("guild_id", "=", guildId)
		.where("infraction_id", "in", [...infractionIds])
		.orderBy("created_at", "asc")
		.orderBy("id", "asc")
		.execute();
	const described = await Promise.all(rows.map(row => describeEvidence(lookups, row)));
	const result = new Map<number, DashboardEvidence[]>();

	for (const [index, row] of rows.entries())
		result.set(row.infraction_id, [
			...(result.get(row.infraction_id) ?? []),
			described[index]!
		]);

	return result;
}

/**
 * Lists a page of the server's evidence, the newest first.
 *
 * @param context The authorized guild, viewer, and configuration.
 * @param request The filter and the page.
 * @returns The page.
 */
export async function getEvidence(
	context: DashboardContext,
	{ filter, page }: RequestOutput<typeof rpcRequestEvidence>
): Promise<ResponseInput<typeof rpcRequestEvidence>> {
	const guildId = context.guild.id;
	const query = database
		.selectFrom("InfractionEvidence as evidence")
		.innerJoin("Infraction as infraction", join =>
			join
				.onRef("infraction.guild_id", "=", "evidence.guild_id")
				.onRef("infraction.id", "=", "evidence.infraction_id")
		)
		.where("evidence.guild_id", "=", guildId)
		.$if(filter.targetId !== undefined, query =>
			query.where("infraction.target_id", "=", filter.targetId!)
		)
		.$if(filter.authorId !== undefined, query =>
			query.where("evidence.author_id", "=", filter.authorId!)
		)
		.$if(filter.infractionId !== undefined, query =>
			query.where("evidence.infraction_id", "=", filter.infractionId!)
		);

	const [{ count }, lookups, viewer] = await Promise.all([
		query.select(eb => eb.fn.countAll<string>().as("count")).executeTakeFirstOrThrow(),
		createLookups(context),
		fetchMember(guildId, context.actor, false)
	]);
	const total = Number(count);
	const lastPage = Math.max(Math.ceil(total / EVIDENCE_PAGE_SIZE), 1);
	const shown = Math.min(page, lastPage);

	const rows = await query
		.selectAll("evidence")
		.select(["infraction.action", "infraction.target_id"])
		.orderBy("evidence.created_at", "desc")
		.orderBy("evidence.id", "desc")
		.limit(EVIDENCE_PAGE_SIZE)
		.offset((shown - 1) * EVIDENCE_PAGE_SIZE)
		.execute();

	const entries = await Promise.all(
		rows.map(async row => ({
			...(await describeEvidence(lookups, row)),
			infraction: {
				id: row.infraction_id,
				action: row.action,
				target: await lookups.person(row.target_id)
			}
		}))
	);

	return {
		entries,
		total,
		page: shown,
		pageSize: EVIDENCE_PAGE_SIZE,
		canManage: EvidenceManager.canManage(viewer, context.config)
	};
}

/**
 * Deletes evidence from the dashboard, checking with Discord that the viewer may still manage it.
 *
 * @param context The authorized guild, viewer, and configuration.
 * @param request The evidence IDs.
 * @returns How many pieces were deleted.
 */
export async function deleteEvidence(
	context: DashboardContext,
	{ ids }: RequestOutput<typeof rpcRequestDeleteEvidence>
): Promise<ResponseInput<typeof rpcRequestDeleteEvidence>> {
	const executor = await fetchMember(context.guild.id, context.actor, true);

	if (!EvidenceManager.canManage(executor, context.config))
		throw new DashboardError("You aren't allowed to delete evidence in this server.");

	const deleted = await EvidenceManager.delete({ ids, executor, config: context.config });

	return { deleted: deleted.length };
}

/**
 * Fetches the viewer as a member of the server.
 *
 * @param guildId The server.
 * @param userId The viewer.
 * @param force Whether to ask Discord instead of trusting the cache.
 * @returns The member.
 * @throws DashboardError when they left the server.
 */
function fetchMember(guildId: string, userId: string, force: boolean): Promise<Member> {
	return client.fetchGuildMember(guildId, userId, { force }).catch((error: unknown) => {
		if (isDiscordNotFoundError(error)) throw new DashboardError("You left this server.");
		throw error;
	});
}
