import { getRouteApi, useNavigate } from "@tanstack/react-router";
import { useServerFn } from "@tanstack/react-start";
import {
	DASHBOARD_CASE_SORTS,
	DASHBOARD_CASE_SOURCES,
	DASHBOARD_CASE_STATUSES,
	DASHBOARD_QUEUE_KINDS,
	type DashboardReviewReply,
	type DashboardCaseList,
	type DashboardQueueItem
} from "@repaint/dashboard-contracts";
import { useState, useEffect, useMemo, useRef } from "react";
import { RefreshCw } from "lucide-react";
import { flagToFlow, loadCases } from "@/server/ModerationDashboard";
import { Field, INPUT, Select, Section, Fold, IdFilter } from "./Controls";
import { ActionDialog } from "./ReviewDialogs";
import { Button } from "@/components/ui/Button";
import { cn } from "@/lib/Utils";
import {
	KIND_NAMES,
	SORT_NAMES,
	SOURCE_NAMES,
	STATUS_NAMES,
	buildCaseQuery,
	formatChannel,
	formatPerson,
	formatSources,
	formatSubject,
	formatTime,
	isRecordShown,
	useShortcuts,
	type CaseSearch,
	type CaseView
} from "@/lib/ModerationDashboard";
import { CaseDialog } from "./CaseView";
import { BanRequestDialog, ReportDialog } from "./RecordViews";

/** The moderation dashboard's route, whose loader holds the sign-in's token for changes. */
const MODERATION_ROUTE = getRouteApi("/_app/moderation/$guildId");

/**
 * Flags a member, or one of their messages, to a flow. It opens or joins a case there, which waits
 * for review whatever the flow's levels say.
 */
export function FlagDialog({
	guildId,
	flows,
	onDone,
	onClose
}: {
	readonly guildId: string;
	/** The flows something can be flagged to. */
	readonly flows: readonly { readonly id: string; readonly name: string }[];
	readonly onDone: (reply: DashboardReviewReply) => void;
	readonly onClose: () => void;
}) {
	const { csrfToken } = MODERATION_ROUTE.useLoaderData();
	const flag = useServerFn(flagToFlow);
	const [flowId, setFlowId] = useState(flows[0]?.id ?? "");
	const [target, setTarget] = useState("");

	return (
		<ActionDialog
			title="Flag to a flow"
			description="Opens or joins a case in the flow you choose, which waits for review. Nothing is done to the member until a moderator confirms it."
			confirmLabel="Flag"
			busyLabel="Flagging…"
			reason={{ label: "Reason", isRequired: false }}
			onRun={reason => flag({ data: { guildId, csrfToken, flowId, target, reason } })}
			onDone={onDone}
			onClose={onClose}
		>
			<Field label="Member ID, mention, or message link">
				<input
					type="text"
					autoComplete="off"
					maxLength={200}
					value={target}
					className={INPUT}
					onChange={event => setTarget(event.target.value)}
				/>
			</Field>
			<Field label="Flow">
				<Select
					label="Flow"
					value={flowId}
					className="w-full"
					options={flows.map(flow => ({ value: flow.id, label: flow.name }))}
					onChange={setFlowId}
				/>
			</Field>
		</ActionDialog>
	);
}

/**
 * Where an open row of each kind is kept in the page's address.
 */
export const OPEN_KEYS = { case: "case", report: "report", ban_request: "request" } as const;

/**
 * Nothing open, as the page's address holds it.
 */
const NOTHING_OPEN: Partial<CaseSearch> = {
	case: undefined,
	report: undefined,
	request: undefined
};

/** Properties for a page of cases. */
interface CasesPageProps {
	/** The server. */
	readonly guildId: string;

	/** The Queue or Cases. */
	readonly view: CaseView;

	/** The page's filters, page, and open case, from its address. */
	readonly search: CaseSearch;
}

/**
 * Lists what waits in the Queue, cases, member reports, and ban requests together, or every case,
 * with filters and pages. Each opens in a dialog, and its address can be shared.
 */
export function CasesPage({ guildId, view, search }: CasesPageProps) {
	const load = useServerFn(loadCases);
	const navigate = useNavigate({ from: "/moderation/$guildId/$view" });
	const query = useMemo(() => buildCaseQuery(view, search), [view, search]);
	const queryKey = JSON.stringify(query);
	const [list, setList] = useState<DashboardCaseList | null>(null);
	const [loading, setLoading] = useState(true);
	const [error, setError] = useState<string | null>(null);
	const [reloads, setReloads] = useState(0);
	const [flagging, setFlagging] = useState(false);
	const [flagReply, setFlagReply] = useState<DashboardReviewReply | null>(null);
	const request = useRef(0);
	const isQueue = view === "queue";

	useEffect(() => {
		const current = ++request.current;
		setLoading(true);
		setError(null);
		load({ data: { guildId, query } })
			.then(result => {
				if (current === request.current) setList(result);
			})
			.catch((failure: unknown) => {
				if (current === request.current)
					setError(
						failure instanceof Error ? failure.message : "Could not load cases."
					);
			})
			.finally(() => {
				if (current === request.current) setLoading(false);
			});
		// The query is compared by value, so an equal search doesn't load again.
	}, [guildId, queryKey, reloads]);

	/**
	 * Changes the address's search, going back to the first page when a filter changes.
	 */
	const update = (changes: Partial<CaseSearch>, keepsPage = false) => {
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
	 * Opens a row in its dialog.
	 */
	const open = (item: DashboardQueueItem) =>
		update({ ...NOTHING_OPEN, [OPEN_KEYS[item.kind]]: item.id }, true);

	/**
	 * Opens the next or previous row on the page, or the first when none is open.
	 */
	const step = (offset: 1 | -1) => {
		const items = list?.items ?? [];
		const index = items.findIndex(item => isOpen(item, search));
		const next = index === -1 ? items[0] : items[index + offset];

		if (next) open(next);
	};

	const isAnythingOpen = Boolean(search.case || search.report || search.request);

	// J and K move through the list, from the page or from an open row.
	useShortcuts({ j: () => step(1), k: () => step(-1) }, isAnythingOpen ? 1 : 0);

	const pages = list ? Math.max(1, Math.ceil(list.total / list.pageSize)) : 1;
	const flowOptions = [
		{ value: "", label: "All flows" },
		...(list?.flows ?? []).map(flow => ({ value: flow.id, label: flow.name }))
	];

	return (
		<Section
			title={isQueue ? "Waiting" : "All cases"}
			counter={
				list ? (
					<span className="text-[15px] text-subtle">
						{isQueue
							? `${list.queue.cases.open} of ${list.queue.cases.limit} cases open`
							: `${list.total} ${list.total === 1 ? "case" : "cases"}`}
					</span>
				) : null
			}
			action={
				<div className="flex flex-wrap gap-2">
					{isQueue && list?.flagFlows.length ? (
						<Button
							variant="secondary"
							className="rounded-[6px]"
							onClick={() => setFlagging(true)}
						>
							Flag
						</Button>
					) : null}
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
						{loading ? "Loading…" : "Refresh"}
					</Button>
				</div>
			}
		>
			<Fold>
				{flagReply ? (
					<p
						role="status"
						className={
							flagReply.done
								? "text-[15px] text-muted-foreground"
								: "text-[15px] text-destructive"
						}
					>
						{flagReply.message}
					</p>
				) : null}
			</Fold>
			{flagging && list ? (
				<FlagDialog
					guildId={guildId}
					flows={list.flagFlows}
					onDone={reply => {
						setFlagging(false);
						setFlagReply(reply);
						if (reply.done) setReloads(count => count + 1);
					}}
					onClose={() => setFlagging(false)}
				/>
			) : null}
			<div className="mb-3 flex flex-wrap items-center gap-2">
				{isQueue ? (
					<Select
						label="Show"
						value={search.show ?? ""}
						options={[
							{ value: "", label: "Everything" },
							...DASHBOARD_QUEUE_KINDS.map(kind => ({
								value: kind,
								label: KIND_NAMES[kind]
							}))
						]}
						onChange={show =>
							update({
								show: DASHBOARD_QUEUE_KINDS.find(kind => kind === show)
							})
						}
					/>
				) : null}
				{isRecordShown(search) ? null : (
					<>
						<Select
							label="Flow"
							value={search.flow ?? ""}
							options={flowOptions}
							onChange={flow => update({ flow: flow || undefined })}
						/>
						<Select
							label="Source"
							value={search.source ?? ""}
							options={[
								{ value: "", label: "All sources" },
								...DASHBOARD_CASE_SOURCES.map(source => ({
									value: source,
									label: SOURCE_NAMES[source]
								}))
							]}
							onChange={source =>
								update({
									source: DASHBOARD_CASE_SOURCES.find(
										entry => entry === source
									)
								})
							}
						/>
					</>
				)}
				{isQueue ? null : (
					<Select
						label="Outcome"
						value={search.status ?? ""}
						options={[
							{ value: "", label: "Any outcome" },
							...DASHBOARD_CASE_STATUSES.map(status => ({
								value: status,
								label: STATUS_NAMES[status]
							}))
						]}
						onChange={status =>
							update({
								status: DASHBOARD_CASE_STATUSES.find(
									entry => entry === status
								)
							})
						}
					/>
				)}
				<Select
					label="Order"
					value={query.sort}
					options={DASHBOARD_CASE_SORTS.map(sort => ({
						value: sort,
						label: SORT_NAMES[sort]
					}))}
					onChange={sort =>
						update({ sort: DASHBOARD_CASE_SORTS.find(entry => entry === sort) })
					}
				/>
				{isQueue ? null : <HistoryFilters search={search} onChange={update} />}
			</div>
			{isQueue && list ? (
				<p className="text-[15px] text-muted-foreground">
					{list.queue.reports.open} of {list.queue.reports.limit} member reports and{" "}
					{list.queue.banRequests.open} of {list.queue.banRequests.limit} ban
					requests wait. Each has its own limit, apart from cases.
				</p>
			) : null}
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
				{list && !list.items.length && !loading && !error ? (
					<p className="rounded-[10px] bg-card px-5 py-4 text-[15.5px] text-muted-foreground">
						{isQueue
							? "Nothing is waiting for review."
							: "No cases match these filters."}
					</p>
				) : null}
				{list?.items.map((item, index) => (
					<button
						key={`${item.kind}:${item.id}`}
						type="button"
						className={cn(
							"flex w-full items-center gap-4 rounded-[10px] bg-card px-5 py-3.5 text-left transition-colors duration-150 animate-in fade-in fill-mode-backwards hover:bg-secondary focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
							isOpen(item, search) && "bg-secondary"
						)}
						aria-current={isOpen(item, search) ? "true" : undefined}
						style={{ animationDelay: `${Math.min(index, 5) * 20}ms` }}
						aria-haspopup="dialog"
						onClick={() => open(item)}
					>
						<QueueRow item={item} showsStatus={!isQueue} />
					</button>
				))}
			</div>
			{list && pages > 1 ? (
				<nav
					className="mt-1 flex items-center justify-end gap-3 text-[15px] text-muted-foreground"
					aria-label="Pages"
				>
					<Button
						variant="secondary"
						className="rounded-[6px]"
						disabled={loading || list.page <= 1}
						onClick={() => update({ page: list.page - 1 }, true)}
					>
						Previous
					</Button>
					<span>
						Page {list.page} of {pages}
					</span>
					<Button
						variant="secondary"
						className="rounded-[6px]"
						disabled={loading || list.page >= pages}
						onClick={() => update({ page: list.page + 1 }, true)}
					>
						Next
					</Button>
				</nav>
			) : null}
			{search.case ? (
				<CaseDialog
					guildId={guildId}
					caseId={search.case}
					onMember={memberId =>
						void navigate({
							params: { guildId, view: "cases" },
							search: { member: memberId }
						})
					}
					onChanged={() => setReloads(count => count + 1)}
					onClose={() => update({ case: undefined }, true)}
				/>
			) : null}
			{search.report ? (
				<ReportDialog
					guildId={guildId}
					id={search.report}
					onChanged={() => setReloads(count => count + 1)}
					onClose={() => update({ report: undefined }, true)}
				/>
			) : null}
			{search.request ? (
				<BanRequestDialog
					guildId={guildId}
					id={search.request}
					onChanged={() => setReloads(count => count + 1)}
					onClose={() => update({ request: undefined }, true)}
				/>
			) : null}
		</Section>
	);
}

/**
 * Checks whether a row is the one open in its dialog.
 *
 * @param item The row.
 * @param search The page's address.
 * @returns Whether it's open.
 */
function isOpen(item: DashboardQueueItem, search: CaseSearch): boolean {
	return search[OPEN_KEYS[item.kind]] === item.id;
}

/**
 * One row of the Queue or of Cases: a case's score and subject, or a report's or request's member.
 */
export function QueueRow({
	item,
	showsStatus
}: {
	/**
	 * The row.
	 */
	readonly item: DashboardQueueItem;
	/**
	 * Whether to name a case's outcome, which the Queue's open cases share.
	 */
	readonly showsStatus: boolean;
}) {
	const time = (
		<span className="shrink-0 text-[14.5px] text-subtle">
			<time dateTime={new Date(item.openedAt).toISOString()}>
				{formatTime(item.openedAt)}
			</time>
		</span>
	);

	if (item.kind === "report") {
		const reporters = `${item.reporters} ${item.reporters === 1 ? "reporter" : "reporters"}`;

		return (
			<>
				<span className="grid h-9 w-[68px] shrink-0 place-items-center rounded-[8px] bg-secondary px-2 text-[14.5px] font-bold">
					Report
				</span>
				<span className="grid min-w-0 flex-1 gap-0.5 [&>span]:text-[15px] [&>span]:text-muted-foreground [&>strong]:truncate [&>strong]:text-[16.5px] [&>strong]:font-semibold">
					<strong>{formatPerson(item.member)}</strong>
					<span>
						{[
							"Member report",
							formatChannel(item.channel),
							reporters,
							item.isMessageDeleted ? "message deleted" : null
						]
							.filter(part => part !== null)
							.join(", ")}
					</span>
				</span>
				{time}
			</>
		);
	}

	if (item.kind === "ban_request")
		return (
			<>
				<span className="grid h-9 w-[68px] shrink-0 place-items-center rounded-[8px] bg-secondary px-2 text-[14.5px] font-bold">
					Ban
				</span>
				<span className="grid min-w-0 flex-1 gap-0.5 [&>span]:text-[15px] [&>span]:text-muted-foreground [&>strong]:truncate [&>strong]:text-[16.5px] [&>strong]:font-semibold">
					<strong>{formatPerson(item.member)}</strong>
					<span>Ban request from {formatPerson(item.requestedBy)}</span>
				</span>
				{time}
			</>
		);

	return (
		<>
			<span
				className="grid h-9 w-[68px] shrink-0 place-items-center rounded-[8px] bg-secondary px-2 text-[14.5px] font-bold tabular-nums"
				aria-label={`Score ${item.score}`}
			>
				{item.score}
			</span>
			<span className="grid min-w-0 flex-1 gap-0.5 [&>span]:text-[15px] [&>span]:text-muted-foreground [&>strong]:truncate [&>strong]:text-[16.5px] [&>strong]:font-semibold">
				<strong>{formatSubject(item.subject)}</strong>
				<span>
					{[
						item.flowName,
						showsStatus ? STATUS_NAMES[item.status] : null,
						formatSources(item.sources) || null
					]
						.filter(part => part !== null)
						.join(", ")}
				</span>
			</span>
			{time}
		</>
	);
}

/**
 * The filters only Cases has: a member, and the days cases opened.
 */
function HistoryFilters({
	search,
	onChange
}: {
	/**
	 * The page's current filters.
	 */
	readonly search: CaseSearch;
	/**
	 * Applies changed filters.
	 */
	readonly onChange: (changes: Partial<CaseSearch>) => void;
}) {
	return (
		<>
			<IdFilter
				label="Member ID or mention"
				placeholder="Member ID"
				value={search.member}
				onChange={member => onChange({ member })}
			/>
			<label className="flex items-center gap-2 text-[15px] text-muted-foreground [&>input]:h-10 [&>input]:rounded-[5px] [&>input]:bg-secondary [&>input]:px-3 [&>input]:text-foreground [&>input]:[color-scheme:dark]">
				<span>Opened from</span>
				<input
					type="date"
					value={search.from ?? ""}
					onChange={event => onChange({ from: event.target.value || undefined })}
				/>
			</label>
			<label className="flex items-center gap-2 text-[15px] text-muted-foreground [&>input]:h-10 [&>input]:rounded-[5px] [&>input]:bg-secondary [&>input]:px-3 [&>input]:text-foreground [&>input]:[color-scheme:dark]">
				<span>to</span>
				<input
					type="date"
					value={search.to ?? ""}
					onChange={event => onChange({ to: event.target.value || undefined })}
				/>
			</label>
		</>
	);
}
