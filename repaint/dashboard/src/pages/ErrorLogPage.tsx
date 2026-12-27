import { useNavigate } from "@tanstack/react-router";
import { useServerFn } from "@tanstack/react-start";
import type { DashboardBotError } from "@repaint/dashboard-contracts";
import {
	ArrowRight,
	CheckCheck,
	ChevronRight,
	Flag,
	MessageSquareText,
	RefreshCw,
	ScrollText,
	Search,
	ShieldAlert,
	TriangleAlert,
	X,
	type LucideIcon
} from "lucide-react";
import {
	useCallback,
	useEffect,
	useMemo,
	useRef,
	useState,
	type MouseEvent,
	type ReactNode
} from "react";
import { toast } from "sonner";
import { PageHeader } from "@/components/settings/Layout";
import { Button } from "@/components/ui/Button";
import { Checkbox } from "@/components/ui/Checkbox";
import {
	Dialog,
	DialogClose,
	DialogContent,
	DialogDescription,
	DialogTitle
} from "@/components/ui/Dialog";
import { Skeleton } from "@/components/ui/Skeleton";
import { useDraft } from "@/lib/Draft";
import {
	ERROR_KINDS,
	errorTask,
	fixTarget,
	timeAgo,
	groupErrors,
	matchesSearch,
	type ErrorGroup,
	type ErrorKind
} from "@/lib/Errors";
import { findPage } from "@/lib/Pages";
import { cn } from "@/lib/Utils";
import { LeavingRow } from "@/pages/commands/CustomCommands";
import { Select } from "@/pages/commands/editor/Fields";
import { deleteErrors, loadErrors } from "@/server/Settings";

const KIND_ICONS: Readonly<Record<ErrorKind, LucideIcon>> = {
	logs: ScrollText,
	automod: ShieldAlert,
	reviews: Flag,
	responses: MessageSquareText,
	other: TriangleAlert
};

/** The most the bot takes off the log in one request. */
const DELETE_BATCH = 100;

/**
 * Actions Repaint couldn't complete in the server, grouped so the same problem is one row, with
 * filters, multi-select to mark them fixed, and a link to the setting behind each.
 */
export function ErrorLogPage() {
	const { workspace } = useDraft();
	const page = findPage("errors");
	const load = useServerFn(loadErrors);
	const remove = useServerFn(deleteErrors);
	const navigate = useNavigate();
	const guildId = workspace.server.id;
	const retention = workspace.limits.error_log_retention_days;

	const [entries, setEntries] = useState<readonly DashboardBotError[] | null>(null);
	const [cursor, setCursor] = useState<string | null>(null);
	const [isLoading, setLoading] = useState(false);
	const [loadFailed, setLoadFailed] = useState(false);
	const [kind, setKind] = useState<ErrorKind | "all">("all");
	const [channel, setChannel] = useState("");
	const [search, setSearch] = useState("");
	const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
	const [anchor, setAnchor] = useState<string | null>(null);
	// Entries marked fixed fold away before they leave the list.
	const [leaving, setLeaving] = useState<ReadonlySet<string>>(new Set());
	const [isDeleting, setDeleting] = useState(false);
	const [openKey, setOpenKey] = useState<string | null>(null);
	const [isClearing, setClearing] = useState(false);
	const request = useRef(0);

	const names = useMemo(() => {
		const map = new Map<string, string>();

		for (const entry of workspace.channels) map.set(`<#${entry.id}>`, `#${entry.name}`);
		for (const entry of workspace.roles) map.set(`<@&${entry.id}>`, `@${entry.name}`);

		return map;
	}, [workspace.channels, workspace.roles]);
	const channelName = useCallback((id: string) => names.get(`<#${id}>`) ?? `#${id}`, [names]);

	const refresh = useCallback(
		async (before?: string) => {
			const id = ++request.current;

			setLoading(true);
			setLoadFailed(false);

			try {
				const page = await load({ data: { guildId, cursor: before } });

				if (id !== request.current) return;

				// Refreshing starts again from the newest; an older page is added after what's shown.
				setEntries(current => {
					if (!before) return page.entries;

					const ids = new Set((current ?? []).map(entry => entry.id));

					return [
						...(current ?? []),
						...page.entries.filter(entry => !ids.has(entry.id))
					];
				});
				setCursor(page.nextCursor);
			} catch {
				if (id === request.current) setLoadFailed(true);
			} finally {
				if (id === request.current) setLoading(false);
			}
		},
		[guildId, load]
	);

	useEffect(() => {
		setEntries(null);
		setSelected(new Set());
		void refresh();

		return () => {
			request.current++;
		};
	}, [refresh]);

	const groups = useMemo(() => groupErrors(entries ?? []), [entries]);
	const kindCounts = useMemo(() => {
		const counts = new Map<ErrorKind, number>();

		for (const group of groups) counts.set(group.kind, (counts.get(group.kind) ?? 0) + 1);

		return counts;
	}, [groups]);
	const channelIds = useMemo(
		() => [...new Set(groups.flatMap(group => group.channelIds))],
		[groups]
	);
	const shown = groups.filter(
		group =>
			(kind === "all" || group.kind === kind) &&
			(!channel || group.channelIds.includes(channel)) &&
			matchesSearch(group, search, channelName)
	);
	const isFiltered = kind !== "all" || Boolean(channel) || Boolean(search.trim());
	const shownSelected = shown.filter(group => selected.has(group.key));
	const selectedIds = groups
		.filter(group => selected.has(group.key))
		.flatMap(group => group.entries.map(entry => entry.id));
	const openGroup = groups.find(group => group.key === openKey) ?? null;

	// A filter that no longer has anything to show goes back to showing everything.
	useEffect(() => {
		if (kind !== "all" && !kindCounts.has(kind)) setKind("all");
		if (channel && !channelIds.includes(channel)) setChannel("");
	}, [kind, kindCounts, channel, channelIds]);

	const toggle = (group: ErrorGroup, event: MouseEvent) => {
		// Radix would toggle it too; the selection is worked out here, with Shift for a range.
		event.preventDefault();

		const isOn = !selected.has(group.key);
		const from = anchor ? shown.findIndex(entry => entry.key === anchor) : -1;
		const to = shown.indexOf(group);
		const range =
			event.shiftKey && from !== -1
				? shown.slice(Math.min(from, to), Math.max(from, to) + 1)
				: [group];

		setSelected(current => {
			const next = new Set(current);

			for (const entry of range) {
				if (isOn) next.add(entry.key);
				else next.delete(entry.key);
			}

			return next;
		});
		setAnchor(group.key);
	};

	const markFixed = async (ids: readonly string[]): Promise<boolean> => {
		setDeleting(true);

		try {
			for (let index = 0; index < ids.length; index += DELETE_BATCH)
				await remove({
					data: {
						guildId,
						csrfToken: workspace.csrfToken,
						ids: ids.slice(index, index + DELETE_BATCH)
					}
				});

			setLeaving(current => new Set([...current, ...ids]));
			setSelected(new Set());
			toast.success(
				ids.length === 1
					? "Marked as fixed"
					: `Marked ${ids.length.toLocaleString("en")} as fixed`
			);

			return true;
		} catch {
			toast.error("Couldn't mark them as fixed. Check your connection, then try again.");

			return false;
		} finally {
			setDeleting(false);
		}
	};

	const clearAll = async () => {
		setDeleting(true);

		try {
			await remove({ data: { guildId, csrfToken: workspace.csrfToken, ids: null } });
			setLeaving(new Set((entries ?? []).map(entry => entry.id)));
			setCursor(null);
			setSelected(new Set());
			setClearing(false);
			toast.success("Error log cleared");
		} catch {
			toast.error("Couldn't clear the error log. Check your connection, then try again.");
		} finally {
			setDeleting(false);
		}
	};

	const fix = (group: ErrorGroup) => {
		const target = fixTarget(group);

		if (!target) return;

		const [slug, key] = target.page.split("/");

		setOpenKey(null);
		void navigate({
			to: "/$guildId/$page",
			params: { guildId, page: slug! },
			search: key ? { open: key } : {},
			resetScroll: false
		});
	};

	if (!page) return null;

	const total = groups.length;
	const isAllShownSelected = shown.length > 0 && shownSelected.length === shown.length;

	return (
		<>
			<PageHeader icon={page.icon} title={page.title} description={page.description} />

			<section className="mb-7">
				<div className="mb-3 flex flex-wrap items-end gap-3">
					<div className="mr-auto grid gap-0.5 max-sm:basis-full">
						<h2 className="ml-1 text-[17px] font-bold tracking-[-0.01em] text-muted-foreground">
							Errors
						</h2>
						<p className="ml-1 text-[15px] text-subtle">
							{entries === null
								? "Loading…"
								: total
									? `${total.toLocaleString("en")} ${total === 1 ? "problem" : "problems"} in the last ${retention} days.`
									: `Nothing in the last ${retention} days.`}
						</p>
					</div>
					<label className="flex h-10 w-64 min-w-0 items-center gap-2 rounded-sm bg-card px-3 max-sm:flex-1 focus-within:ring-2 focus-within:ring-ring">
						<Search aria-hidden="true" className="size-4 shrink-0 text-subtle" />
						<input
							type="search"
							aria-label="Search errors"
							placeholder="Search errors"
							value={search}
							className="min-w-0 flex-1 bg-transparent text-[15.5px] outline-none placeholder:text-subtle"
							onChange={event => setSearch(event.target.value)}
						/>
					</label>
					<Button
						variant="secondary"
						className="h-10 rounded-sm px-3.5 text-[15px]"
						disabled={isLoading}
						onClick={() => void refresh()}
					>
						<RefreshCw
							aria-hidden="true"
							className={cn(isLoading && "animate-spin")}
						/>
						Refresh
					</Button>
				</div>
				<div className="mb-2.5 flex flex-wrap items-center gap-x-3 gap-y-3">
					<div className="mr-auto">
						{kindCounts.size > 1 ? (
							<div
								role="radiogroup"
								aria-label="Kind"
								className="flex w-fit flex-wrap gap-1 rounded-md bg-card p-1 duration-200 animate-in fade-in"
							>
								{(
									[
										["all", "All", total],
										...ERROR_KINDS.filter(([value]) =>
											kindCounts.has(value)
										).map(
											([value, label]) =>
												[
													value,
													label,
													kindCounts.get(value)!
												] as const
										)
									] as const
								).map(([value, label, count]) => (
									<button
										key={value}
										type="button"
										role="radio"
										aria-checked={kind === value}
										className="flex h-8 items-center gap-2 rounded-sm px-3.5 pointer-coarse:h-10 text-[14.5px] font-medium text-muted-foreground transition-colors hover:text-foreground aria-checked:bg-secondary aria-checked:text-foreground"
										onClick={() => setKind(value)}
									>
										{label}
										<span className="text-subtle tabular-nums">
											{count}
										</span>
									</button>
								))}
							</div>
						) : null}
					</div>
					{channelIds.length > 1 ? (
						<Select
							label="Channel"
							value={channel}
							className="w-52 max-sm:w-full"
							options={[
								{ value: "", label: "Every channel" },
								...channelIds.map(id => ({
									value: id,
									label: channelName(id)
								}))
							]}
							onChange={setChannel}
						/>
					) : null}
				</div>

				{loadFailed && entries === null ? (
					<div className="flex flex-wrap items-center gap-3 rounded-lg bg-card px-5 py-4 text-[15.5px] duration-200 animate-in fade-in">
						<TriangleAlert
							aria-hidden="true"
							className="size-5 text-destructive"
						/>
						<span className="mr-auto">
							The error log couldn't be loaded. Check your connection, then try
							again.
						</span>
						<Button
							variant="secondary"
							className="rounded-md"
							onClick={() => void refresh()}
						>
							Try again
						</Button>
					</div>
				) : entries === null ? (
					<div
						className="grid gap-px overflow-hidden rounded-lg bg-card"
						aria-busy="true"
					>
						{[0, 1, 2, 3].map(index => (
							<div key={index} className="flex items-center gap-4 px-4 py-4">
								<Skeleton className="size-5 rounded-sm" />
								<Skeleton className="h-5 flex-1" />
								<Skeleton className="h-5 w-24" />
							</div>
						))}
					</div>
				) : !total ? (
					<div className="grid justify-items-center gap-1.5 rounded-lg bg-card px-5 py-10 text-center duration-200 animate-in fade-in">
						<CheckCheck aria-hidden="true" className="mb-1 size-8 text-success" />
						<p className="text-[17px] font-semibold">No errors</p>
						<p className="max-w-md text-[15.5px] text-muted-foreground">
							Everything Repaint tried in the last {retention} days went
							through. If something fails, it shows up here with what to check.
						</p>
					</div>
				) : (
					<div className="rounded-lg bg-card">
						<div className="sticky top-[63px] z-10 flex min-h-14 items-center gap-3 rounded-t-lg border-b border-border bg-card px-4 py-2">
							<Checkbox
								aria-label="Select every error shown"
								checked={
									isAllShownSelected
										? true
										: shownSelected.length
											? "indeterminate"
											: false
								}
								disabled={!shown.length}
								onCheckedChange={() =>
									setSelected(current => {
										const next = new Set(current);

										for (const group of shown) {
											if (isAllShownSelected)
												next.delete(group.key);
											else next.add(group.key);
										}

										return next;
									})
								}
							/>
							{selected.size ? (
								<div className="flex flex-1 flex-wrap items-center gap-2 duration-150 animate-in fade-in slide-in-from-left-1">
									<span className="mr-auto text-[15.5px] font-semibold">
										{selected.size} selected
									</span>
									<Button
										variant="ghost"
										className="rounded-md text-[15px]"
										onClick={() => setSelected(new Set())}
									>
										<X aria-hidden="true" />
										Clear selection
									</Button>
									<Button
										className="rounded-md text-[15px]"
										disabled={isDeleting}
										onClick={() => void markFixed(selectedIds)}
									>
										<CheckCheck aria-hidden="true" />
										Mark{" "}
										{selected.size === 1
											? "it"
											: `${selected.size}`}{" "}
										as fixed
									</Button>
								</div>
							) : (
								<div className="flex flex-1 items-center gap-2 duration-150 animate-in fade-in">
									<span className="mr-auto text-[15px] text-muted-foreground">
										{isFiltered
											? `${shown.length} of ${total} shown`
											: "Select errors to mark them fixed."}
										{isFiltered ? null : (
											<span className="pointer-coarse:hidden">
												{" "}
												Shift-click selects a range.
											</span>
										)}
									</span>
									{!isFiltered ? (
										<Button
											variant="ghost"
											className="rounded-md text-[15px] text-muted-foreground hover:text-destructive"
											onClick={() => setClearing(true)}
										>
											Clear the log
										</Button>
									) : null}
								</div>
							)}
						</div>

						{shown.length ? (
							<ul>
								{shown.map(group => (
									<li key={group.key}>
										<LeavingRow
											isLeaving={group.entries.every(entry =>
												leaving.has(entry.id)
											)}
											onGone={() => {
												const gone = new Set(
													group.entries.map(
														entry => entry.id
													)
												);

												setEntries(current =>
													(current ?? []).filter(
														entry => !gone.has(entry.id)
													)
												);
												setLeaving(
													current =>
														new Set(
															[...current].filter(
																id => !gone.has(id)
															)
														)
												);
											}}
										>
											<ErrorRow
												group={group}
												isSelected={selected.has(group.key)}
												channelName={channelName}
												onToggle={event => toggle(group, event)}
												onOpen={() => setOpenKey(group.key)}
											/>
										</LeavingRow>
									</li>
								))}
							</ul>
						) : (
							<p className="px-5 py-8 text-center text-[15.5px] text-muted-foreground duration-200 animate-in fade-in">
								No errors match these filters.
							</p>
						)}
					</div>
				)}

				{cursor && entries !== null ? (
					<Button
						variant="secondary"
						className="mt-3 h-10 w-full rounded-md text-[15px]"
						disabled={isLoading}
						onClick={() => void refresh(cursor)}
					>
						{isLoading ? "Loading…" : "Load older errors"}
					</Button>
				) : null}
			</section>

			<ErrorDialog
				group={openGroup}
				names={names}
				channelName={channelName}
				isDeleting={isDeleting}
				onOpenChange={open => !open && setOpenKey(null)}
				onFix={fix}
				onMarkFixed={group =>
					void markFixed(group.entries.map(entry => entry.id)).then(
						done => done && setOpenKey(null)
					)
				}
			/>

			<Dialog open={isClearing} onOpenChange={setClearing}>
				<DialogContent className="rounded-lg border-0 bg-card sm:max-w-md">
					<DialogTitle className="text-xl font-semibold">
						Clear the error log?
					</DialogTitle>
					<DialogDescription className="text-[15.5px]">
						Every error is marked as fixed, including older ones not loaded here.
						Any that happen again come back.
					</DialogDescription>
					<div className="flex justify-end gap-2">
						<DialogClose asChild>
							<Button variant="secondary" className="rounded-md">
								Cancel
							</Button>
						</DialogClose>
						<Button
							variant="destructive"
							className="rounded-md"
							disabled={isDeleting}
							onClick={() => void clearAll()}
						>
							Clear the log
						</Button>
					</div>
				</DialogContent>
			</Dialog>
		</>
	);
}

function ErrorRow({
	group,
	isSelected,
	channelName,
	onToggle,
	onOpen
}: {
	readonly group: ErrorGroup;
	readonly isSelected: boolean;
	readonly channelName: (id: string) => string;
	readonly onToggle: (event: MouseEvent) => void;
	readonly onOpen: () => void;
}) {
	const Icon = KIND_ICONS[group.kind];
	const [first, ...others] = group.channelIds;

	return (
		<div
			className={cn(
				"flex items-center gap-3 border-t border-border pl-4 transition-colors first:border-t-0",
				isSelected ? "bg-primary/[0.08]" : "hover:bg-card-hover"
			)}
		>
			<Checkbox
				aria-label={`Select ${group.latest.title}`}
				checked={isSelected}
				onClick={onToggle}
			/>
			<button
				type="button"
				aria-haspopup="dialog"
				className="group flex min-w-0 flex-1 items-center gap-3.5 py-3.5 pr-4 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
				onClick={onOpen}
			>
				<Icon
					aria-hidden="true"
					className="size-5 shrink-0 text-subtle max-sm:hidden"
				/>
				<span className="grid min-w-0 flex-1 gap-0.5">
					<span className="line-clamp-2 text-[16px] font-medium wrap-anywhere sm:line-clamp-1">
						{group.latest.title}
					</span>
					<span className="line-clamp-2 text-[14.5px] wrap-anywhere text-muted-foreground sm:line-clamp-1">
						{errorTask(group.latest)}
						{first ? ` · ${channelName(first)}` : ""}
						{others.length ? ` and ${others.length} more` : ""}
					</span>
					<span className="text-[14.5px] text-subtle sm:hidden">
						{timeAgo(group.latest.lastSeenAt)}
					</span>
				</span>
				{group.occurrences > 1 ? (
					<span
						className="shrink-0 rounded-sm bg-secondary px-2 py-0.5 text-[13.5px] font-medium text-muted-foreground tabular-nums"
						aria-label={`${group.occurrences} times`}
					>
						×{group.occurrences.toLocaleString("en")}
					</span>
				) : null}
				<time
					dateTime={group.latest.lastSeenAt}
					title={new Date(group.latest.lastSeenAt).toLocaleString()}
					className="w-24 shrink-0 text-right text-[14.5px] text-subtle tabular-nums max-sm:hidden"
				>
					{timeAgo(group.latest.lastSeenAt)}
				</time>
				<ChevronRight
					aria-hidden="true"
					className="size-[18px] shrink-0 text-subtle transition-colors group-hover:text-foreground"
				/>
			</button>
		</div>
	);
}

function ErrorDialog({
	group,
	names,
	channelName,
	isDeleting,
	onOpenChange,
	onFix,
	onMarkFixed
}: {
	readonly group: ErrorGroup | null;
	readonly names: ReadonlyMap<string, string>;
	readonly channelName: (id: string) => string;
	readonly isDeleting: boolean;
	readonly onOpenChange: (open: boolean) => void;
	readonly onFix: (group: ErrorGroup) => void;
	readonly onMarkFixed: (group: ErrorGroup) => void;
}) {
	// Keeps showing the error while the dialog closes.
	const last = useRef(group);

	if (group) last.current = group;

	const shown = group ?? last.current;

	if (!shown) return null;

	const { latest } = shown;
	const target = fixTarget(shown);
	const isLogOnly = /^logging\.(warn|mute|kick|ban|unmute|unban)_done$/.test(
		latest.responseKey ?? ""
	);

	return (
		<Dialog open={group !== null} onOpenChange={onOpenChange}>
			<DialogContent className="max-h-[calc(100dvh-min(4rem,8dvh))] grid-rows-[auto_minmax(0,1fr)_auto] gap-0 overflow-hidden rounded-lg border-0 bg-background p-0 sm:max-w-xl">
				<div className="grid gap-1 border-b border-border px-5 py-4">
					<DialogTitle className="text-[18px] font-semibold">
						{latest.title}
					</DialogTitle>
					<DialogDescription className="text-[15px]">
						{errorTask(latest)}
						{shown.occurrences > 1
							? ` · ${shown.occurrences.toLocaleString("en")} times`
							: ""}
					</DialogDescription>
				</div>
				<div className="grid content-start gap-5 overflow-y-auto overscroll-contain px-5 py-5 text-[15.5px]">
					<div className="grid gap-2">
						<p>{withNames(latest.description, names)}</p>
						{isLogOnly ? (
							<p className="text-muted-foreground">
								The moderation action went through. Only its log message
								didn't send.
							</p>
						) : null}
					</div>
					<div className="grid gap-1.5 rounded-md bg-card p-4">
						<span className="text-[14.5px] font-semibold text-muted-foreground">
							What to check
						</span>
						<p>{withNames(latest.solution, names)}</p>
					</div>
					{shown.entries.length > 1 ? (
						<div className="grid gap-2">
							<span className="text-[14.5px] font-semibold text-muted-foreground">
								Where it happened
							</span>
							<ul className="grid gap-px overflow-hidden rounded-md bg-card">
								{shown.entries.map(entry => (
									<li
										key={entry.id}
										className="flex items-center gap-3 px-4 py-2.5"
									>
										<span className="mr-auto truncate">
											{entry.channelId
												? channelName(entry.channelId)
												: "No channel"}
											{entry.targetId ? (
												<span className="text-muted-foreground">
													{" "}
													· user {entry.targetId}
												</span>
											) : null}
										</span>
										<span className="text-[14.5px] text-muted-foreground tabular-nums">
											{entry.occurrences > 1
												? `×${entry.occurrences} · `
												: ""}
											{timeAgo(entry.lastSeenAt)}
										</span>
									</li>
								))}
							</ul>
						</div>
					) : null}
					<dl className="grid grid-cols-[auto_1fr] gap-x-5 gap-y-1.5 text-[14.5px]">
						<Detail label="Error code" isCode>
							{latest.code}
						</Detail>
						{shown.entries.length === 1 && latest.channelId ? (
							<Detail label="Channel">{channelName(latest.channelId)}</Detail>
						) : null}
						{shown.entries.length === 1 && latest.targetId ? (
							<Detail label="User ID" isCode>
								{latest.targetId}
							</Detail>
						) : null}
						{latest.responseKey ? (
							<Detail label="Response" isCode>
								{latest.responseKey}
							</Detail>
						) : null}
						{latest.ruleId ? (
							<Detail label="Rule" isCode>
								{latest.ruleId}
							</Detail>
						) : null}
						<Detail label="First seen">
							{new Date(
								shown.entries.reduce(
									(earliest, entry) =>
										entry.firstSeenAt < earliest
											? entry.firstSeenAt
											: earliest,
									latest.firstSeenAt
								)
							).toLocaleString()}
						</Detail>
						<Detail label="Last seen">
							{new Date(latest.lastSeenAt).toLocaleString()}
						</Detail>
						<Detail label="Reference" isCode>
							{latest.id}
						</Detail>
					</dl>
				</div>
				<div className="flex flex-wrap items-center gap-2 border-t border-border px-5 py-3.5">
					<Button
						variant="secondary"
						className="rounded-md"
						disabled={isDeleting}
						onClick={() => onMarkFixed(shown)}
					>
						<CheckCheck aria-hidden="true" />
						Mark as fixed
					</Button>
					{target ? (
						<Button className="ml-auto rounded-md" onClick={() => onFix(shown)}>
							{target.label}
							<ArrowRight aria-hidden="true" />
						</Button>
					) : (
						<DialogClose asChild>
							<Button className="ml-auto rounded-md">Close</Button>
						</DialogClose>
					)}
				</div>
			</DialogContent>
		</Dialog>
	);
}

function Detail({
	label,
	isCode = false,
	children
}: {
	readonly label: string;
	readonly isCode?: boolean;
	readonly children: ReactNode;
}) {
	return (
		<>
			<dt className="text-muted-foreground">{label}</dt>
			<dd className={cn("min-w-0 break-all", isCode && "font-mono text-[14px]")}>
				{children}
			</dd>
		</>
	);
}

/**
 * Shows the server's channel and role names in place of mentions such as `<#123>`.
 */
function withNames(text: string, names: ReadonlyMap<string, string>): ReactNode {
	const parts: ReactNode[] = [];
	let offset = 0;

	for (const match of text.matchAll(/<(#|@&|@!?)(\d{17,20})>/g)) {
		const [token, kind, id] = match;

		parts.push(text.slice(offset, match.index));
		parts.push(
			<span
				key={match.index}
				title={id}
				className="rounded-[3px] bg-primary/15 px-1 whitespace-nowrap text-lilac"
			>
				{names.get(token) ?? `${kind === "#" ? "#" : "@"}${id}`}
			</span>
		);
		offset = match.index + token.length;
	}

	return offset ? [...parts, text.slice(offset)] : text;
}
