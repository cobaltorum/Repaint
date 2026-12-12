import { DB, DetectionCaseStatus } from "@repaint/database";
import {
	MEMBER_PAGE_SIZE,
	DashboardAccountLink,
	DashboardCaseQuery,
	DashboardMemberContent,
	DashboardMemberQuery,
	DashboardPerson,
	rpcRequestMember,
	rpcRequestMemberSearch
} from "@repaint/dashboard-contracts";
import { Kysely } from "kysely";
import { DiscordSnowflake } from "@sapphire/snowflake";
import { RequestOutput, ResponseInput } from "@repaint/rpc";
import { Member } from "@repaint/discord-core";
import { FeedRow, readSignalCases, describeLiveSignal } from "@lib/live/Live.js";
import { readAgeConfirmation, DashboardContext } from "@lib/Dashboard.js";
import { listQueue } from "@lib/Queue.js";
import { surfaceName } from "@lib/detection/Cases.js";
import { CaseLookups, describeSummary } from "@lib/detection/CaseBrowser.js";
import { isDiscordNotFoundError, captureError } from "@lib/Utils.js";
import { client, database } from "@root/Runtime.js";
import { readAccountLinks, fetchViewer, createLookups } from "./detection/managers/Dashboard.js";
import { readInfractionEvidence } from "@lib/infractions/EvidenceViews.js";

/**
 * How much the server keeps about a member.
 */
export interface MemberCounts {
	/** Their cases. */
	readonly cases: number;

	/** Their open cases. */
	readonly openCases: number;

	/** Their signals. */
	readonly signals: number;

	/** Their infractions. */
	readonly infractions: number;

	/** Notes about them. */
	readonly notes: number;

	/** Names of theirs kept. */
	readonly names: number;
}

/**
 * Counts what the server keeps about a member.
 *
 * @param database The database.
 * @param guildId The server.
 * @param memberId The member.
 * @returns The counts.
 */
export async function readMemberCounts(
	database: Kysely<DB>,
	guildId: string,
	memberId: string
): Promise<MemberCounts> {
	const cases = database
		.selectFrom("DetectionCase")
		.select(eb => eb.fn.countAll<string>().as("count"))
		.where("guild_id", "=", guildId)
		.where("member_id", "=", memberId);
	const [all, open, signals, infractions, notes, names] = await Promise.all([
		cases.executeTakeFirstOrThrow(),
		cases.where("status", "=", DetectionCaseStatus.Open).executeTakeFirstOrThrow(),
		database
			.selectFrom("DetectionSignal")
			.select(eb => eb.fn.countAll<string>().as("count"))
			.where("guild_id", "=", guildId)
			.where("member_id", "=", memberId)
			.executeTakeFirstOrThrow(),
		database
			.selectFrom("Infraction")
			.select(eb => eb.fn.countAll<string>().as("count"))
			.where("guild_id", "=", guildId)
			.where("target_id", "=", memberId)
			.executeTakeFirstOrThrow(),
		database
			.selectFrom("ModeratorNote")
			.select(eb => eb.fn.countAll<string>().as("count"))
			.where("guild_id", "=", guildId)
			.where("target_id", "=", memberId)
			.executeTakeFirstOrThrow(),
		database
			.selectFrom("DetectionName")
			.select(eb => eb.fn.countAll<string>().as("count"))
			.where("guild_id", "=", guildId)
			.where("member_id", "=", memberId)
			.executeTakeFirstOrThrow()
	]);

	return {
		cases: Number(all.count),
		openCases: Number(open.count),
		signals: Number(signals.count),
		infractions: Number(infractions.count),
		notes: Number(notes.count),
		names: Number(names.count)
	};
}

/**
 * Reads a page of a member's signals, the newest first, each with its case.
 *
 * @param database The database.
 * @param guildId The server.
 * @param memberId The member.
 * @param page The page, from 1.
 * @returns The signals.
 */
export async function readMemberSignals(
	database: Kysely<DB>,
	guildId: string,
	memberId: string,
	page: number
): Promise<FeedRow[]> {
	const rows = await database
		.selectFrom("DetectionSignal")
		.select([
			"id",
			"source",
			"plugin_app_id",
			"kind",
			"confidence",
			"fallback",
			"member_id",
			"channel_id",
			"created_at"
		])
		.where("guild_id", "=", guildId)
		.where("member_id", "=", memberId)
		.orderBy("created_at", "desc")
		.orderBy("id", "desc")
		.limit(MEMBER_PAGE_SIZE)
		.offset(pageOffset(page))
		.execute();
	const cases = await readSignalCases(
		database,
		guildId,
		rows.map(row => row.id)
	);

	return rows.map(row => ({ ...row, case: cases.get(row.id) ?? null }));
}

/**
 * Reads a page of a member's infractions, the newest first.
 *
 * @param database The database.
 * @param guildId The server.
 * @param memberId The member.
 * @param page The page, from 1.
 * @returns The infractions.
 */
export function readMemberInfractions(
	database: Kysely<DB>,
	guildId: string,
	memberId: string,
	page: number
) {
	return database
		.selectFrom("Infraction")
		.select(["id", "action", "reason", "executor_id", "created_at", "expires_at"])
		.where("guild_id", "=", guildId)
		.where("target_id", "=", memberId)
		.orderBy("created_at", "desc")
		.orderBy("id", "desc")
		.limit(MEMBER_PAGE_SIZE)
		.offset(pageOffset(page))
		.execute();
}

/**
 * Reads a page of the notes about a member, the newest first.
 *
 * @param database The database.
 * @param guildId The server.
 * @param memberId The member.
 * @param page The page, from 1.
 * @returns The notes.
 */
export function readMemberNotes(
	database: Kysely<DB>,
	guildId: string,
	memberId: string,
	page: number
) {
	return database
		.selectFrom("ModeratorNote")
		.select(["id", "content", "author_id", "created_at", "updated_at"])
		.where("guild_id", "=", guildId)
		.where("target_id", "=", memberId)
		.orderBy("created_at", "desc")
		.orderBy("id", "desc")
		.limit(MEMBER_PAGE_SIZE)
		.offset(pageOffset(page))
		.execute();
}

/**
 * Reads a page of a member's kept names, the newest first.
 *
 * @param database The database.
 * @param guildId The server.
 * @param memberId The member.
 * @param page The page, from 1.
 * @returns The names.
 */
export function readMemberNames(
	database: Kysely<DB>,
	guildId: string,
	memberId: string,
	page: number
) {
	return database
		.selectFrom("DetectionName")
		.select(["id", "surface", "value", "first_seen_at"])
		.where("guild_id", "=", guildId)
		.where("member_id", "=", memberId)
		.orderBy("first_seen_at", "desc")
		.orderBy("id", "desc")
		.limit(MEMBER_PAGE_SIZE)
		.offset(pageOffset(page))
		.execute();
}

/**
 * Finds how many entries come before a page.
 *
 * @param page The page, from 1.
 * @returns The offset.
 */
function pageOffset(page: number): number {
	return (page - 1) * MEMBER_PAGE_SIZE;
}

/**
 * How many members a search offers.
 */
const SEARCH_RESULTS = 10;

/**
 * Which sections this viewer may see.
 */
interface ShownSections {
	/** Infractions, for those who could run /inspect-infraction. */
	readonly infractions: boolean;

	/** Notes, for those who could run /note. */
	readonly notes: boolean;

	/** Names, once the viewer confirmed their age. */
	readonly names: boolean;
}

/**
 * Reads a member's page, present or gone, and one of its sections. Infractions and notes show only
 * to those who could read them in Discord, and names only once the viewer confirmed their age.
 *
 * @param context The authorized guild and viewer.
 * @param request The member, section, and page.
 * @returns The page.
 */
export async function getMember(
	context: DashboardContext,
	{ query }: RequestOutput<typeof rpcRequestMember>
): Promise<ResponseInput<typeof rpcRequestMember>> {
	const { guild, actor } = context;
	const { memberId } = query;
	const [viewer, counts, confirmedAt, member, lookups] = await Promise.all([
		fetchViewer(guild.id, actor),
		readMemberCounts(database, guild.id, memberId),
		readAgeConfirmation(database, actor),
		findMember(guild.id, memberId),
		createLookups(context)
	]);
	const [seesInfractions, seesNotes, links] = await Promise.all([
		mayRun(context, viewer, "inspect-infraction"),
		mayRun(context, viewer, "note"),
		readAccountLinks(guild.id, lookups, memberId)
	]);
	const shown: ShownSections = {
		infractions: seesInfractions,
		notes: seesNotes,
		names: confirmedAt !== null
	};

	return {
		person: await lookups.person(memberId),
		createdAt: DiscordSnowflake.timestampFrom(memberId),
		isMember: member !== null,
		joinedAt: member?.joinedAt?.getTime() ?? null,
		openCases: counts.openCases,
		counts: {
			cases: counts.cases,
			signals: counts.signals,
			infractions: shown.infractions ? counts.infractions : null,
			notes: shown.notes ? counts.notes : null,
			names: shown.names ? counts.names : null,
			links: links.length
		},
		content: await readSection(guild.id, query, lookups, shown, links),
		page: query.page,
		pageSize: MEMBER_PAGE_SIZE
	};
}

/**
 * Finds members by name, ID, or mention. An ID finds someone who left too, as long as Discord
 * knows them.
 *
 * @param context The authorized guild and viewer.
 * @param request What was searched.
 * @returns The people found.
 */
export async function searchMembers(
	context: DashboardContext,
	{ search }: RequestOutput<typeof rpcRequestMemberSearch>
): Promise<ResponseInput<typeof rpcRequestMemberSearch>> {
	const id = /^(?:<@!?)?(\d{17,20})>?$/.exec(search)?.[1];

	if (id) {
		const person = await (await createLookups(context)).person(id);

		// Nobody Discord knows nothing of is offered.
		return person.username === null ? [] : [person];
	}

	const found = await client.searchGuildMembers(context.guild.id, {
		query: search,
		limit: SEARCH_RESULTS
	});

	return [...found.values()].map((member): DashboardPerson => ({
		id: member.id,
		name: member.displayName,
		username: member.user.username
	}));
}

/**
 * Reads one section of a member's page.
 *
 * @param guildId The server.
 * @param query The member, section, and page.
 * @param lookups Names, as the viewer may be told them.
 * @param shown Which sections the viewer may see.
 * @param links The accounts linked to theirs.
 * @returns The section.
 */
async function readSection(
	guildId: string,
	{ memberId, section, page }: DashboardMemberQuery,
	lookups: CaseLookups,
	shown: ShownSections,
	links: readonly DashboardAccountLink[]
): Promise<DashboardMemberContent> {
	switch (section) {
		case "cases": {
			const found = await listQueue(
				database,
				guildId,
				DashboardCaseQuery.parse({ view: "history", memberId, sort: "newest", page })
			);
			const items = await Promise.all(
				found.entries.flatMap(entry =>
					entry.kind === "case"
						? [describeSummary(lookups, entry.row, entry.row.sources)]
						: []
				)
			);

			return { section, items };
		}
		case "signals": {
			const rows = await readMemberSignals(database, guildId, memberId, page);

			return {
				section,
				items: await Promise.all(rows.map(row => describeLiveSignal(lookups, row)))
			};
		}
		case "infractions": {
			if (!shown.infractions) return { section: "hidden", why: "infractions" };

			const rows = await readMemberInfractions(database, guildId, memberId, page);
			const evidence = await readInfractionEvidence(
				lookups,
				guildId,
				rows.map(row => row.id)
			);
			const items = await Promise.all(
				rows.map(async row => ({
					id: row.id,
					action: row.action,
					reason: row.reason,
					by: await lookups.person(row.executor_id),
					at: row.created_at.getTime(),
					expiresAt: row.expires_at?.getTime() ?? null,
					evidence: evidence.get(row.id) ?? []
				}))
			);

			return { section, items };
		}
		case "notes": {
			if (!shown.notes) return { section: "hidden", why: "notes" };

			const rows = await readMemberNotes(database, guildId, memberId, page);
			const items = await Promise.all(
				rows.map(async row => ({
					id: row.id,
					content: row.content,
					by: await lookups.person(row.author_id),
					at: row.created_at.getTime(),
					editedAt: row.updated_at?.getTime() ?? null
				}))
			);

			return { section, items };
		}
		case "names": {
			if (!shown.names) return { section: "hidden", why: "unconfirmed" };

			const rows = await readMemberNames(database, guildId, memberId, page);

			return {
				section,
				items: rows.map(row => ({
					id: row.id,
					surface: surfaceName(row.surface),
					value: row.value,
					firstSeenAt: row.first_seen_at.getTime()
				}))
			};
		}
		case "links":
			return {
				section,
				items: links.slice((page - 1) * MEMBER_PAGE_SIZE, page * MEMBER_PAGE_SIZE)
			};
	}
}

/**
 * Checks whether the viewer could run a command in Discord.
 *
 * @param context The authorized guild.
 * @param viewer The viewer.
 * @param command The command.
 * @returns Whether they could.
 */
async function mayRun(
	{ config }: DashboardContext,
	viewer: Member,
	command: string
): Promise<boolean> {
	return (
		config.isCommandEnabled(command) &&
		(await config.canExecuteApplicationCommand(viewer, command))
	);
}

/**
 * Finds a member in the server, or null for someone who isn't.
 *
 * @param guildId The server.
 * @param userId The user.
 * @returns The member.
 */
async function findMember(guildId: string, userId: string): Promise<Member | null> {
	try {
		return await client.fetchGuildMember(guildId, userId);
	} catch (error) {
		if (!isDiscordNotFoundError(error))
			captureError(error, "Could not read a member for their page.", {
				guild_id: guildId
			});

		return null;
	}
}
