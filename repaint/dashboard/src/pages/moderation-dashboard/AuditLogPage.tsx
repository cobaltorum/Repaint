import { Link, useNavigate } from "@tanstack/react-router";
import { useServerFn } from "@tanstack/react-start";
import { RefreshCw } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import {
	AUDIT_ACTION_LABELS,
	AUDIT_KIND_LABELS,
	DASHBOARD_AUDIT_ACTOR_TYPES,
	DASHBOARD_AUDIT_KINDS,
	type DashboardAuditEntry,
	type DashboardAuditLog
} from "@repaint/dashboard-contracts";
import { Button } from "@/components/ui/Button";
import { cn } from "@/lib/Utils";
import {
	ACTOR_FILTER_NAMES,
	RECORD_LINKS,
	buildAuditFilter,
	describeAuditDetails,
	type AuditSearch,
	formatTime
} from "@/lib/ModerationDashboard";
import { useNames } from "@/lib/Names";
import { exportAuditLog, loadAuditLog } from "@/server/ModerationDashboard";
import { NOTHING_OPEN } from "./OpenRecord";
import { Empty, ListSkeleton, Section, Select, Fold, IdFilter } from "./Controls";

/** Properties for the audit log page. */
interface AuditLogPageProps {
	/** The server. */
	readonly guildId: string;

	/** The page's filters and page, from its address. */
	readonly search: AuditSearch;
}

/**
 * Lists a server's audit log, the newest first, with filters and pages, and exports what matches
 * as a CSV file.
 */
export function AuditLogPage({ guildId, search }: AuditLogPageProps) {
	const load = useServerFn(loadAuditLog);
	const download = useServerFn(exportAuditLog);
	const navigate = useNavigate({ from: "/moderation/$guildId/audit" });
	const filter = useMemo(() => buildAuditFilter(search), [search]);
	const page = search.page ?? 1;
	const requestKey = JSON.stringify([filter, page]);
	const [loaded, setLog] = useState<DashboardAuditLog | null>(null);
	const log = useNames(guildId, loaded);
	const [loading, setLoading] = useState(true);
	const [exporting, setExporting] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [notice, setNotice] = useState<string | null>(null);
	const [reloads, setReloads] = useState(0);
	const request = useRef(0);

	useEffect(() => {
		const current = ++request.current;
		setLoading(true);
		setError(null);
		load({ data: { guildId, filter, page } })
			.then(result => {
				if (current === request.current) setLog(result);
			})
			.catch((failure: unknown) => {
				if (current === request.current)
					setError(
						failure instanceof Error
							? failure.message
							: "Could not load the audit log."
					);
			})
			.finally(() => {
				if (current === request.current) setLoading(false);
			});
		// The filter is compared by value, so an equal search doesn't load again.
	}, [guildId, requestKey, reloads]);

	/**
	 * Changes the address's search, going back to the first page when a filter changes.
	 */
	const update = (changes: Partial<AuditSearch>, keepsPage = false) => {
		setNotice(null);
		void navigate({
			search: previous => ({
				...previous,
				...changes,
				...(keepsPage ? {} : { page: undefined })
			}),
			replace: true
		});
	};

	/**
	 * Downloads the entries that match as a CSV file.
	 */
	const exportEntries = async () => {
		if (exporting) return;

		setExporting(true);
		setNotice(null);
		try {
			const file = await download({ data: { guildId, filter } });
			const url = URL.createObjectURL(new Blob([file.csv], { type: "text/csv" }));
			const anchor = document.createElement("a");

			anchor.href = url;
			anchor.download = `audit-log-${guildId}-${new Date().toISOString().slice(0, 10)}.csv`;
			anchor.click();
			URL.revokeObjectURL(url);
			setNotice(
				file.count < file.total
					? `Exported the newest ${file.count} of ${file.total} entries. Narrow the filters or dates to export the rest.`
					: `Exported ${file.count} ${file.count === 1 ? "entry" : "entries"}.`
			);
		} catch (failure) {
			setNotice(
				failure instanceof Error ? failure.message : "Could not export the audit log."
			);
		} finally {
			setExporting(false);
		}
	};

	const pages = log ? Math.max(1, Math.ceil(log.total / log.pageSize)) : 1;
	const isFiltered = Object.values(filter).some(value => value !== undefined);

	return (
		<Section
			title="Entries"
			counter={
				log ? (
					<span className="text-[15px] text-subtle">
						{log.total} {log.total === 1 ? "entry" : "entries"}, kept{" "}
						{log.retentionDays} days
					</span>
				) : null
			}
			action={
				<div className="flex flex-wrap gap-2">
					<Button
						variant="secondary"
						className="rounded-[6px]"
						disabled={exporting || !log?.total}
						aria-busy={exporting}
						onClick={() => void exportEntries()}
					>
						{exporting ? "Exporting…" : "Export CSV"}
					</Button>
					<Button
						variant="secondary"
						className="rounded-[6px]"
						disabled={loading}
						aria-busy={loading}
						onClick={() => setReloads(count => count + 1)}
					>
						<RefreshCw
							aria-hidden="true"
							className={cn("size-4", loading && "animate-spin")}
						/>
						Refresh
					</Button>
				</div>
			}
		>
			<div className="mb-3 flex flex-wrap items-center gap-2">
				<Select
					label="Type"
					value={search.kind ?? ""}
					options={[
						{ value: "", label: "Every type" },
						...DASHBOARD_AUDIT_KINDS.map(kind => ({
							value: kind,
							label: AUDIT_KIND_LABELS[kind]
						}))
					]}
					onChange={kind =>
						update({ kind: DASHBOARD_AUDIT_KINDS.find(entry => entry === kind) })
					}
				/>
				<Select
					label="Taken by"
					value={search.moderator ? "Moderator" : (search.by ?? "")}
					options={[
						{ value: "", label: "Anyone" },
						...DASHBOARD_AUDIT_ACTOR_TYPES.map(type => ({
							value: type,
							label: ACTOR_FILTER_NAMES[type]
						}))
					]}
					onChange={by => {
						const type = DASHBOARD_AUDIT_ACTOR_TYPES.find(entry => entry === by);

						// A moderator's ID only fits with moderators.
						update({
							by: type,
							moderator: type === "Moderator" ? search.moderator : undefined
						});
					}}
				/>
				<IdFilter
					label="Moderator ID or mention"
					placeholder="Moderator ID"
					value={search.moderator}
					onChange={moderator => update({ moderator, by: undefined })}
				/>
				<IdFilter
					label="Member ID or mention"
					placeholder="Member ID"
					value={search.member}
					onChange={member => update({ member })}
				/>
				<label className="flex items-center gap-2 text-[15px] text-muted-foreground [&>input]:h-10 [&>input]:rounded-[5px] [&>input]:bg-secondary [&>input]:px-3 [&>input]:text-foreground [&>input]:[color-scheme:dark]">
					<span>From</span>
					<input
						type="date"
						value={search.from ?? ""}
						onChange={event => update({ from: event.target.value || undefined })}
					/>
				</label>
				<label className="flex items-center gap-2 text-[15px] text-muted-foreground [&>input]:h-10 [&>input]:rounded-[5px] [&>input]:bg-secondary [&>input]:px-3 [&>input]:text-foreground [&>input]:[color-scheme:dark]">
					<span>to</span>
					<input
						type="date"
						value={search.to ?? ""}
						onChange={event => update({ to: event.target.value || undefined })}
					/>
				</label>
			</div>
			<Fold>
				{notice ? (
					<p role="status" className="text-[15px] text-muted-foreground">
						{notice}
					</p>
				) : null}
			</Fold>
			<Fold>
				{error ? (
					<p
						role="alert"
						className="rounded-[10px] bg-destructive/15 px-5 py-3.5 text-[15.5px] text-destructive duration-200 animate-in fade-in"
					>
						{error}
					</p>
				) : null}
			</Fold>
			<div
				className="grid gap-2 transition-opacity duration-200 aria-busy:opacity-60"
				aria-busy={loading}
			>
				{!log && !error ? <ListSkeleton /> : null}
				{log && !log.entries.length && !loading && !error ? (
					<Empty>
						{isFiltered
							? "No entries match these filters."
							: `Nothing was recorded in the last ${log.retentionDays} days.`}
					</Empty>
				) : null}
				{log?.entries.map((entry, index) => (
					<div
						key={entry.id}
						className="flex items-center gap-4 rounded-[10px] bg-card px-5 py-3.5 duration-200 animate-in fade-in fill-mode-backwards"
						style={{ animationDelay: `${Math.min(index, 5) * 20}ms` }}
					>
						<AuditRow entry={entry} />
					</div>
				))}
			</div>
			{log && pages > 1 ? (
				<nav
					className="mt-1 flex items-center justify-end gap-3 text-[15px] text-muted-foreground"
					aria-label="Pages"
				>
					<Button
						variant="secondary"
						className="rounded-[6px]"
						disabled={loading || log.page <= 1}
						onClick={() => update({ page: log.page - 1 }, true)}
					>
						Previous
					</Button>
					<span>
						Page {log.page} of {pages}
					</span>
					<Button
						variant="secondary"
						className="rounded-[6px]"
						disabled={loading || log.page >= pages}
						onClick={() => update({ page: log.page + 1 }, true)}
					>
						Next
					</Button>
				</nav>
			) : null}
		</Section>
	);
}

/**
 * One entry: what was done, by whom, to whom and where, its reason, and a link to its record.
 */
export function AuditRow({
	entry
}: {
	/**
	 * The entry.
	 */
	readonly entry: DashboardAuditEntry;
}) {
	const { reference } = entry;
	const record =
		reference && reference.type !== "infraction" ? RECORD_LINKS[reference.type] : null;

	return (
		<>
			<span className="grid min-w-0 flex-1 gap-0.5 [&>span]:text-[15px] [&>span]:text-muted-foreground [&>strong]:truncate [&>strong]:text-[16.5px] [&>strong]:font-semibold">
				<strong>{AUDIT_ACTION_LABELS[entry.action]}</strong>
				<span>{describeAuditDetails(entry).join(", ")}</span>
				{entry.reason ? <span>Reason: {entry.reason}</span> : null}
				{entry.note ? <span>{entry.note}</span> : null}
				{reference && record ? (
					<span>
						<Link
							className="font-semibold text-foreground underline decoration-white/30 underline-offset-4 transition-colors hover:decoration-white"
							to="."
							search={(previous: Record<string, unknown>) => ({
								...previous,
								...NOTHING_OPEN,
								[record.key]: reference.id
							})}
							resetScroll={false}
							aria-haspopup="dialog"
						>
							{record.label}
						</Link>
					</span>
				) : null}
			</span>
			<span className="shrink-0 text-[14.5px] text-subtle">
				<time dateTime={new Date(entry.at).toISOString()}>{formatTime(entry.at)}</time>
			</span>
		</>
	);
}
