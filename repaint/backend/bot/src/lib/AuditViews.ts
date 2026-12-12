import { AuditActorType, AuditEntry } from "@repaint/database";
import {
	AUDIT_ACTION_LABELS,
	AUDIT_ACTOR_LABELS,
	AUDIT_KIND_LABELS,
	DashboardAuditEntry,
	DashboardAuditExport,
	MAX_EXPORTED_AUDIT_ENTRIES,
	rpcRequestAuditExport,
	rpcRequestAuditLog
} from "@repaint/dashboard-contracts";
import { RequestOutput, ResponseInput } from "@repaint/rpc";
import { isAuditAction, isAuditReference, listAuditEntries } from "@lib/AuditLog.js";
import { CaseLookups } from "@lib/detection/CaseBrowser.js";
import { DashboardContext } from "@lib/Dashboard.js";
import { visibleChannelName } from "@lib/Permissions.js";
import { database } from "@root/Runtime.js";
import { fetchViewer, createLookups } from "./detection/managers/Dashboard.js";

/**
 * The most bytes of an export's file, as it's sent. A reply from the bot holds 8 MiB, and an
 * export of long reasons could pass that before its limit on entries.
 */
export const MAX_EXPORT_BYTES = 6 * 1_024 * 1_024;

/**
 * What a spreadsheet would read as the start of a formula, whether or not spaces come first. A
 * cell that starts so is written as text.
 */
const FORMULA_START = /^(?:\s*[=+\-@＝＋－＠]|[\t\r\n])/;

/**
 * The export's columns, in order.
 */
const CSV_COLUMNS = [
	"Time (UTC)",
	"Type",
	"Action",
	"By",
	"By ID",
	"Name of what acted",
	"Member ID",
	"Channel ID",
	"Channel",
	"Record",
	"Record ID",
	"Count",
	"Until (UTC)",
	"Reason",
	"Note"
];

/**
 * Describes one entry for the dashboard.
 *
 * @param lookups Names, as the viewer may be told them.
 * @param row The entry.
 * @returns The entry, or null for an action this version doesn't know.
 */
export async function describeAuditEntry(
	lookups: CaseLookups,
	row: AuditEntry
): Promise<DashboardAuditEntry | null> {
	const { action, reference_type: referenceType, reference_id: referenceId } = row;

	if (!isAuditAction(action)) return null;

	const [person, target, channel] = await Promise.all([
		row.actor_type === AuditActorType.Moderator && row.actor_id
			? lookups.person(row.actor_id)
			: null,
		row.target_id ? lookups.person(row.target_id) : null,
		row.channel_id ? lookups.channel(row.channel_id) : null
	]);

	return {
		id: row.id,
		at: row.at.getTime(),
		kind: row.kind,
		action,
		actor: { type: row.actor_type, person, name: row.actor_name },
		target,
		channel,
		reference:
			referenceType && referenceId && isAuditReference(referenceType)
				? { type: referenceType, id: referenceId }
				: null,
		reason: row.reason,
		count: row.count,
		until: row.until?.getTime() ?? null,
		note: row.note
	};
}

/**
 * Writes one cell of a CSV file, quoted, and never as a formula.
 *
 * @param value The cell's value.
 * @returns The cell.
 */
export function csvCell(value: string | number | null): string {
	let text = value === null ? "" : String(value);

	if (FORMULA_START.test(text)) text = `'${text}`;

	return `"${text.replaceAll('"', '""')}"`;
}

/**
 * Writes entries as a CSV file, stopping before it grows too large to send.
 *
 * @param rows The entries, in the order they're written.
 * @param total How many entries match, which may be more than the rows.
 * @param nameChannel Gets a channel's name, or null where the viewer mayn't be told it.
 * @param maxBytes The most bytes the file may take as it's sent.
 * @returns The file, how many entries it holds, and how many matched.
 */
export function writeAuditCsv(
	rows: readonly AuditEntry[],
	total: number,
	nameChannel: (channelId: string) => string | null,
	maxBytes = MAX_EXPORT_BYTES
): DashboardAuditExport {
	// The mark lets a spreadsheet read the file as UTF-8.
	const lines = [`﻿${csvLine(CSV_COLUMNS)}`];
	let bytes = 0;

	for (const row of rows) {
		const written = csvLine([
			row.at.toISOString(),
			AUDIT_KIND_LABELS[row.kind],
			isAuditAction(row.action) ? AUDIT_ACTION_LABELS[row.action] : row.action,
			AUDIT_ACTOR_LABELS[row.actor_type],
			row.actor_id,
			row.actor_name,
			row.target_id,
			row.channel_id,
			row.channel_id ? nameChannel(row.channel_id) : null,
			row.reference_type,
			row.reference_id,
			row.count,
			row.until?.toISOString() ?? null,
			row.reason,
			row.note
		]);

		// As it's sent, where quotes and line breaks take more room.
		bytes += Buffer.byteLength(JSON.stringify(written));

		if (bytes > maxBytes) break;

		lines.push(written);
	}

	return { csv: `${lines.join("\r\n")}\r\n`, count: lines.length - 1, total };
}

/**
 * Writes one line of a CSV file.
 *
 * @param cells The line's values.
 * @returns The line.
 */
function csvLine(cells: readonly (string | number | null)[]): string {
	return cells.map(csvCell).join(",");
}

/**
 * How many entries a page of the audit log lists.
 */
const AUDIT_PAGE_SIZE = 50;

/**
 * A day, in milliseconds.
 */
const DAY_MS = 86_400_000;

/**
 * Lists a page of the server's audit log.
 *
 * @param context The authorized guild, viewer, and configuration.
 * @param request The filter and the page.
 * @returns The page.
 */
export async function getAuditLog(
	context: DashboardContext,
	{ filter, page }: RequestOutput<typeof rpcRequestAuditLog>
): Promise<ResponseInput<typeof rpcRequestAuditLog>> {
	const retentionDays = context.config.limit("audit_log_retention_days");
	const [found, lookups] = await Promise.all([
		listAuditEntries(database, context.guild.id, filter, cutoffOf(retentionDays), {
			page,
			size: AUDIT_PAGE_SIZE
		}),
		createLookups(context)
	]);
	const entries = await Promise.all(found.rows.map(row => describeAuditEntry(lookups, row)));

	return {
		entries: entries.filter(entry => entry !== null),
		total: found.total,
		page: found.page,
		pageSize: AUDIT_PAGE_SIZE,
		retentionDays
	};
}

/**
 * Writes the server's matching entries as a CSV file, the newest first. A channel is named only
 * where the viewer can see it.
 *
 * @param context The authorized guild, viewer, and configuration.
 * @param request The filter.
 * @returns The file.
 */
export async function exportAuditLog(
	{ guild, actor, config }: DashboardContext,
	{ filter }: RequestOutput<typeof rpcRequestAuditExport>
): Promise<ResponseInput<typeof rpcRequestAuditExport>> {
	const cutoff = cutoffOf(config.limit("audit_log_retention_days"));
	const [found, viewer] = await Promise.all([
		listAuditEntries(database, guild.id, filter, cutoff, {
			page: 1,
			size: MAX_EXPORTED_AUDIT_ENTRIES
		}),
		fetchViewer(guild.id, actor)
	]);

	return writeAuditCsv(found.rows, found.total, channelId =>
		visibleChannelName(guild.id, channelId, viewer)
	);
}

/**
 * Finds when entries pass what the server's plan keeps, whether or not they're removed yet.
 *
 * @param retentionDays How many days the plan keeps entries.
 * @returns The time.
 */
function cutoffOf(retentionDays: number): Date {
	return new Date(Date.now() - retentionDays * DAY_MS);
}
