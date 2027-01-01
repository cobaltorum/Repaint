import { getRouteApi, useNavigate } from "@tanstack/react-router";
import { useServerFn } from "@tanstack/react-start";
import { RefreshCw } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import type {
	DashboardEvidence,
	DashboardEvidenceEntry,
	DashboardEvidenceFilter,
	DashboardEvidenceList
} from "@repaint/dashboard-contracts";
import { Button } from "@/components/ui/Button";
import { cn } from "@/lib/Utils";
import { formatPerson, formatTime, type EvidenceSearch } from "@/lib/ModerationDashboard";
import { useNames } from "@/lib/Names";
import { deleteEvidence, loadEvidence } from "@/server/ModerationDashboard";
import { Empty, FILTERS, Fold, IdFilter, ListSkeleton, RecordIdFilter, Section } from "./Controls";

const MODERATION_ROUTE = getRouteApi("/_app/moderation/$guildId");

/** How long a removed row takes to fade out before the list reloads. */
const REMOVE_MS = 200;

/** How long a Delete button waits for its confirmation. */
const CONFIRM_MS = 4_000;

const LINK =
	"font-semibold text-foreground underline decoration-white/30 underline-offset-4 transition-colors hover:decoration-white";

/** Properties for the Evidence page. */
interface EvidencePageProps {
	/** The server. */
	readonly guildId: string;

	/** The page's filters and page, from its address. */
	readonly search: EvidenceSearch;
}

/**
 * Lists a server's infraction evidence, the newest first, with filters and pages. Members allowed
 * to manage evidence can delete it.
 */
export function EvidencePage({ guildId, search }: EvidencePageProps) {
	const { csrfToken } = MODERATION_ROUTE.useLoaderData();
	const load = useServerFn(loadEvidence);
	const remove = useServerFn(deleteEvidence);
	const navigate = useNavigate({ from: "/moderation/$guildId/evidence" });
	const filter = useMemo(
		(): DashboardEvidenceFilter => ({
			targetId: search.member,
			authorId: search.moderator,
			infractionId: search.infraction
		}),
		[search.member, search.moderator, search.infraction]
	);
	const page = search.page ?? 1;
	const requestKey = JSON.stringify([filter, page]);
	const [loaded, setList] = useState<DashboardEvidenceList | null>(null);
	const list = useNames(guildId, loaded);
	const [loading, setLoading] = useState(true);
	const [error, setError] = useState<string | null>(null);
	const [notice, setNotice] = useState<string | null>(null);
	const [removing, setRemoving] = useState<ReadonlySet<number>>(new Set());
	const [reloads, setReloads] = useState(0);
	const request = useRef(0);

	useEffect(() => {
		const current = ++request.current;
		setLoading(true);
		setError(null);
		load({ data: { guildId, filter, page } })
			.then(result => {
				if (current === request.current) setList(result);
			})
			.catch((failure: unknown) => {
				if (current === request.current)
					setError(
						failure instanceof Error
							? failure.message
							: "Could not load the evidence."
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
	const update = (changes: Partial<EvidenceSearch>, keepsPage = false) => {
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
	 * Deletes one piece of evidence, fading its row out before the list reloads.
	 */
	const deleteOne = async (id: number) => {
		setNotice(null);
		try {
			const reply = await remove({ data: { guildId, csrfToken, ids: [id] } });

			setRemoving(previous => new Set(previous).add(id));
			setNotice(
				reply.deleted ? "Deleted the evidence." : "That evidence was already gone."
			);
			setTimeout(() => {
				setRemoving(new Set());
				setReloads(count => count + 1);
			}, REMOVE_MS);
		} catch (failure) {
			setNotice(
				failure instanceof Error ? failure.message : "Could not delete the evidence."
			);
		}
	};

	const pages = list ? Math.max(1, Math.ceil(list.total / list.pageSize)) : 1;
	const isFiltered = Object.values(filter).some(value => value !== undefined);

	return (
		<Section
			title="Evidence"
			counter={
				list ? (
					<span className="text-[15px] text-subtle">
						{list.total} {list.total === 1 ? "piece" : "pieces"}
					</span>
				) : null
			}
			action={
				<Button
					variant="secondary"
					className="rounded-md"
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
			}
		>
			<div className={FILTERS}>
				<IdFilter
					label="Member ID or mention"
					placeholder="Member ID"
					value={search.member}
					onChange={member => update({ member })}
				/>
				<IdFilter
					label="Moderator ID or mention"
					placeholder="Added by (ID)"
					value={search.moderator}
					onChange={moderator => update({ moderator })}
				/>
				<RecordIdFilter
					label="Infraction ID"
					placeholder="Infraction ID"
					value={search.infraction}
					onChange={infraction => update({ infraction })}
				/>
			</div>
			<Fold>
				{notice ? (
					<p role="status" className="ml-1 text-[15px] text-muted-foreground">
						{notice}
					</p>
				) : null}
			</Fold>
			<Fold>
				{error ? (
					<p
						role="alert"
						className="rounded-lg bg-destructive/15 px-5 py-3.5 text-[15.5px] text-destructive duration-200 animate-in fade-in"
					>
						{error}
					</p>
				) : null}
			</Fold>
			<div
				className="grid grid-cols-[minmax(0,1fr)] gap-2 transition-opacity duration-200 aria-busy:opacity-60"
				aria-busy={loading}
			>
				{!list && !error ? <ListSkeleton /> : null}
				{list && !list.entries.length && !loading && !error ? (
					<Empty>
						{isFiltered
							? "No evidence matches these filters."
							: "No evidence yet. Moderators add it with -e on a punishment, or with the evidence command."}
					</Empty>
				) : null}
				{list?.entries.map((entry, index) => (
					<div
						key={entry.id}
						className={cn(
							"flex items-start gap-4 rounded-lg bg-card px-5 py-3.5 max-sm:flex-wrap max-sm:gap-y-2.5 max-sm:px-4 duration-200 animate-in fade-in fill-mode-backwards",
							removing.has(entry.id) &&
								"animate-out fade-out slide-out-to-left-2 fill-mode-forwards"
						)}
						style={{ animationDelay: `${Math.min(index, 5) * 20}ms` }}
					>
						<EvidenceRow
							entry={entry}
							canDelete={list.canManage}
							onFilterInfraction={() =>
								update({ infraction: entry.infraction.id })
							}
							onDelete={() => deleteOne(entry.id)}
						/>
					</div>
				))}
			</div>
			{list && pages > 1 ? (
				<nav
					className="mt-1 flex items-center justify-end gap-3 text-[15px] text-muted-foreground"
					aria-label="Pages"
				>
					<Button
						variant="secondary"
						className="rounded-md"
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
						className="rounded-md"
						disabled={loading || list.page >= pages}
						onClick={() => update({ page: list.page + 1 }, true)}
					>
						Next
					</Button>
				</nav>
			) : null}
		</Section>
	);
}

/**
 * One piece of evidence: the link, text or files, its infraction, who added it and when, and, for
 * evidence managers, a Delete button that asks once more.
 */
function EvidenceRow({
	entry,
	canDelete,
	onFilterInfraction,
	onDelete
}: {
	/** The evidence. */
	readonly entry: DashboardEvidenceEntry;
	/** Whether the viewer may delete it. */
	readonly canDelete: boolean;
	/** Shows only this infraction's evidence. */
	readonly onFilterInfraction: () => void;
	/** Deletes it. */
	readonly onDelete: () => Promise<void>;
}) {
	const [confirming, setConfirming] = useState(false);
	const [deleting, setDeleting] = useState(false);

	useEffect(() => {
		if (!confirming) return;

		const timer = setTimeout(() => setConfirming(false), CONFIRM_MS);
		return () => clearTimeout(timer);
	}, [confirming]);

	return (
		<>
			<span className="grid min-w-0 flex-1 gap-1 [&>span]:text-[15px] [&>span]:text-muted-foreground">
				<EvidenceContent evidence={entry} />
				<span>
					{entry.infraction.action}{" "}
					<button type="button" className={LINK} onClick={onFilterInfraction}>
						#{entry.infraction.id}
					</button>{" "}
					for {formatPerson(entry.infraction.target)}, added by{" "}
					{formatPerson(entry.by)}
				</span>
			</span>
			<span className="flex shrink-0 flex-col items-end gap-2 text-[14.5px] text-subtle max-sm:basis-full max-sm:flex-row max-sm:items-center max-sm:justify-between">
				<time dateTime={new Date(entry.at).toISOString()}>{formatTime(entry.at)}</time>
				{canDelete ? (
					<Button
						variant={confirming ? "destructive" : "secondary"}
						className="h-9 rounded-md px-3 text-[14.5px] transition-colors duration-150"
						disabled={deleting}
						aria-busy={deleting}
						onClick={() => {
							if (!confirming) return setConfirming(true);

							setDeleting(true);
							void onDelete().finally(() => setDeleting(false));
						}}
					>
						{deleting ? "Deleting…" : confirming ? "Confirm delete" : "Delete"}
					</Button>
				) : null}
			</span>
		</>
	);
}

/**
 * Shows a piece of evidence: a link, or the message holding its files, opens in a new tab and is never previewed, so opening the
 * page doesn't contact the linked site. Text keeps its line breaks.
 */
export function EvidenceContent({ evidence }: { readonly evidence: DashboardEvidence }) {
	// The bot only stores http and https links; this guards against anything else regardless.
	if (evidence.kind !== "Text" && /^https?:\/\//i.test(evidence.content))
		return (
			<a
				className={cn(LINK, "text-[16px] break-all")}
				href={evidence.content}
				target="_blank"
				rel="noopener noreferrer nofollow"
				referrerPolicy="no-referrer"
			>
				{evidence.kind === "Media"
					? `${evidence.files} ${evidence.files === 1 ? "file" : "files"} in the evidence channel`
					: evidence.content}
			</a>
		);

	return (
		<p className="text-[16px] break-words whitespace-pre-wrap text-foreground">
			{evidence.content}
		</p>
	);
}
