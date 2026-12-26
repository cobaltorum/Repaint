import { Link } from "@tanstack/react-router";
import { useServerFn } from "@tanstack/react-start";
import {
	AUDIT_ACTION_LABELS,
	LIVE_COUNTERS,
	type DashboardAuditEntry,
	type DashboardOverview,
	type DashboardQueueItem
} from "@repaint/dashboard-contracts";
import type { ReactNode } from "react";
import { SettingSection } from "@/components/settings/Layout";
import { Button } from "@/components/ui/Button";
import { Skeleton } from "@/components/ui/Skeleton";
import {
	describeAuditDetails,
	formatChannel,
	formatPerson,
	formatSources,
	formatSubject,
	formatTime,
	COUNTER_HINTS,
	COUNTER_NAMES,
	describePipeline,
	usePolled
} from "@/lib/ModerationDashboard";
import { useNames } from "@/lib/Names";
import { cn } from "@/lib/Utils";
import { openRecord } from "./OpenRecord";
import { loadOverview } from "@/server/ModerationDashboard";
import { Fold } from "./Controls";

/**
 * How often the Overview reads again while it's visible, in milliseconds. Its description in the
 * sidebar says 15 seconds.
 */
const POLL_MS = 15_000;

/**
 * Whether anything needs a moderator right now: what waits for review, the last minute, how
 * content scanning stands, and what Repaint did by itself.
 */
export function OverviewPage({ guildId }: { readonly guildId: string }) {
	const load = useServerFn(loadOverview);
	const polled = usePolled(
		() => load({ data: { guildId } }),
		POLL_MS,
		guildId,
		"The Overview couldn't be loaded."
	);
	const overview = useNames(guildId, polled.value);

	return (
		<>
			<Fold>
				{polled.error ? (
					<p
						role="alert"
						className="mb-6 rounded-lg bg-destructive/15 px-5 py-3.5 text-[15.5px] text-destructive duration-200 animate-in fade-in"
					>
						{polled.error}
						{overview
							? " Showing what was read last."
							: " Repaint tries again shortly."}
					</p>
				) : null}
			</Fold>
			{overview ? (
				<div className="duration-300 animate-in fade-in">
					<Overview guildId={guildId} overview={overview} />
				</div>
			) : polled.error ? null : (
				<OverviewSkeleton />
			)}
		</>
	);
}

function Overview({
	guildId,
	overview
}: {
	readonly guildId: string;
	readonly overview: DashboardOverview;
}) {
	const { queue } = overview;
	const pipeline = describePipeline(overview.pipeline);

	return (
		<>
			<SettingSection
				label="Waiting for review"
				note={`${queue.cases.open} of ${queue.cases.limit} cases, ${queue.reports.open} of ${queue.reports.limit} member reports, and ${queue.banRequests.open} of ${queue.banRequests.limit} ban requests are open.`}
			>
				{overview.waiting.length ? (
					overview.waiting.map(item => (
						<Link
							key={`${item.kind}:${item.id}`}
							from="/moderation/$guildId/"
							to="."
							search={previous => ({
								...previous,
								...openRecord(item.kind, item.id)
							})}
							resetScroll={false}
							aria-haspopup="dialog"
							className="block rounded-lg transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none [&>div]:transition-colors [&>div]:duration-150 hover:[&>div]:bg-secondary"
						>
							<WaitingRow item={item} />
						</Link>
					))
				) : (
					<Empty>Nothing is waiting for review.</Empty>
				)}
				{overview.waitingTotal > overview.waiting.length ? (
					<PageLink to="/moderation/$guildId/$view" guildId={guildId} view="queue">
						See all {overview.waitingTotal} in the Queue
					</PageLink>
				) : null}
			</SettingSection>

			<SettingSection
				label="Last minute"
				note="What AI Auto Moderation counted over the last minute. Hover a number for what it counts."
			>
				{overview.lastMinute ? (
					<>
						<dl className="grid grid-cols-4 gap-2 max-md:grid-cols-2">
							{LIVE_COUNTERS.map(counter => (
								<div
									key={counter}
									title={COUNTER_HINTS[counter]}
									className="rounded-lg bg-card px-5 py-4"
								>
									<dt className="text-[15px] text-muted-foreground">
										{COUNTER_NAMES[counter]}
									</dt>
									<dd className="mt-1 text-[28px] font-bold tabular-nums">
										{overview.lastMinute![counter].toLocaleString()}
									</dd>
								</div>
							))}
						</dl>
						{Date.now() - overview.countingSince < 60_000 ? (
							<p className="ml-1 text-sm text-subtle">
								Repaint started counting less than a minute ago, so these
								cover only part of it.
							</p>
						) : null}
					</>
				) : (
					<Empty>Nothing is counted while AI Auto Moderation is off.</Empty>
				)}
				<PageLink to="/moderation/$guildId/live" guildId={guildId}>
					See busiest channels and newest signals on Live
				</PageLink>
			</SettingSection>

			<SettingSection label="Content scanning">
				<div className="rounded-lg bg-card px-5 py-4">
					<p className="flex items-center gap-2.5 text-[17px] font-semibold">
						<span
							aria-hidden="true"
							className={cn(
								"size-2.5 shrink-0 rounded-full",
								pipeline.isWorking ? "bg-emerald-400" : "bg-subtle"
							)}
						/>
						{pipeline.headline}
					</p>
					<ul className="mt-2 grid gap-1 pl-5 text-[15.5px] text-muted-foreground">
						{pipeline.lines.map(line => (
							<li key={line}>{line}</li>
						))}
					</ul>
				</div>
			</SettingSection>

			{overview.plugins.length ? (
				<SettingSection label="Plugins">
					{overview.plugins.map(app => (
						<Row
							key={app.name}
							title={app.name}
							details={[
								app.heardAt === null
									? "Not heard from yet"
									: app.isQuiet
										? "Nothing sent lately, so new cases are marked as not checked by it"
										: "Sending signals",
								`${app.accepted} signals stored today, ${app.refused} refused`,
								app.isWebhookFailing ? "its notices are failing" : null
							]}
						/>
					))}
				</SettingSection>
			) : null}

			<SettingSection label="Recent automatic actions">
				{overview.automatic.length ? (
					overview.automatic.map(entry => (
						<AutomaticRow key={entry.id} entry={entry} />
					))
				) : (
					<Empty>No automatic actions were recorded lately.</Empty>
				)}
				<PageLink to="/moderation/$guildId/audit" guildId={guildId}>
					See everything in the audit log
				</PageLink>
			</SettingSection>
		</>
	);
}

/**
 * Something waiting for review: a case with its score, a member report, or a ban request.
 */
function WaitingRow({ item }: { readonly item: DashboardQueueItem }) {
	const badge =
		item.kind === "case" ? (
			<span aria-label={`Score ${item.score}`}>{item.score}</span>
		) : item.kind === "report" ? (
			"Report"
		) : (
			"Ban"
		);

	return item.kind === "report" ? (
		<Row
			badge={badge}
			title={formatPerson(item.member)}
			details={[
				"Member report",
				formatChannel(item.channel),
				`${item.reporters} ${item.reporters === 1 ? "reporter" : "reporters"}`,
				item.isMessageDeleted ? "message deleted" : null
			]}
			time={item.openedAt}
		/>
	) : item.kind === "ban_request" ? (
		<Row
			badge={badge}
			title={formatPerson(item.member)}
			details={[`Ban request from ${formatPerson(item.requestedBy)}`]}
			time={item.openedAt}
		/>
	) : (
		<Row
			badge={badge}
			title={formatSubject(item.subject)}
			details={[item.flowName, formatSources(item.sources) || null]}
			time={item.openedAt}
		/>
	);
}

function AutomaticRow({ entry }: { readonly entry: DashboardAuditEntry }) {
	return (
		<Row
			title={AUDIT_ACTION_LABELS[entry.action]}
			details={[
				...describeAuditDetails(entry),
				entry.reason ? `Reason: ${entry.reason}` : null
			]}
			time={entry.at}
		/>
	);
}

/**
 * A row in one of the Overview's lists.
 */
function Row({
	badge,
	title,
	details,
	time
}: {
	readonly badge?: ReactNode;
	readonly title: string;
	readonly details: readonly (string | null)[];
	readonly time?: number;
}) {
	return (
		<div className="flex items-center gap-x-4 gap-y-1 max-sm:flex-wrap rounded-lg bg-card px-5 py-3.5 duration-200 animate-in fade-in fill-mode-backwards">
			{badge ? (
				<span className="grid h-9 w-[68px] shrink-0 place-items-center rounded-md bg-secondary px-2 text-[14.5px] font-bold tabular-nums">
					{badge}
				</span>
			) : null}
			<span className="grid min-w-0 flex-1 gap-0.5">
				<strong className="truncate text-[16.5px] font-semibold">{title}</strong>
				<span className="text-[15px] text-muted-foreground">
					{details.filter(part => part !== null).join(", ")}
				</span>
			</span>
			{time === undefined ? null : (
				<time
					dateTime={new Date(time).toISOString()}
					className={cn(
						"shrink-0 text-[14.5px] text-subtle max-sm:basis-full",
						badge && "max-sm:pl-[84px]"
					)}
				>
					{formatTime(time)}
				</time>
			)}
		</div>
	);
}

/**
 * A link under one of the Overview's lists, to the page with all of it.
 */
function PageLink({
	to,
	guildId,
	view,
	children
}: {
	readonly to:
		"/moderation/$guildId/$view" | "/moderation/$guildId/live" | "/moderation/$guildId/audit";
	readonly guildId: string;
	readonly view?: string;
	readonly children: ReactNode;
}) {
	return (
		<Button asChild variant="secondary" className="justify-self-start rounded-md">
			<Link to={to} params={{ guildId, view: view ?? "" }} search={{}}>
				{children}
			</Link>
		</Button>
	);
}

function Empty({ children }: { readonly children: ReactNode }) {
	return (
		<p className="rounded-lg bg-card px-5 py-4 text-[15.5px] text-muted-foreground">
			{children}
		</p>
	);
}

function OverviewSkeleton() {
	return (
		<div aria-busy="true" aria-label="Loading the Overview" className="grid gap-7">
			{[3, 1, 1].map((rows, index) => (
				<div key={index} className="grid gap-2">
					<Skeleton className="ml-1 h-4 w-44 rounded-sm bg-card" />
					{Array.from({ length: rows }, (_, row) => (
						<Skeleton key={row} className="h-[68px] rounded-lg bg-card" />
					))}
				</div>
			))}
		</div>
	);
}
