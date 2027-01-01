import {
	LIVE_COUNTERS,
	DASHBOARD_CASE_SOURCES,
	type DashboardLiveCounts,
	type DashboardPipeline,
	type DashboardLiveCounter,
	type DashboardLivePoint,
	type DashboardLive,
	type DashboardLiveSignal
} from "@repaint/dashboard-contracts";
import { useState, useEffect, useRef } from "react";
import { Link, useNavigate } from "@tanstack/react-router";
import { useServerFn } from "@tanstack/react-start";
import { cn } from "@/lib/Utils";
import {
	COUNTER_HINTS,
	COUNTER_NAMES,
	describePipeline,
	SOURCE_NAMES,
	STATUS_NAMES,
	formatChannel,
	formatPerson,
	formatTime,
	LIVE_RANGES,
	RANGE_INFO,
	usePolled,
	type LiveSearch
} from "@/lib/ModerationDashboard";
import { useNames } from "@/lib/Names";
import { HelpTip } from "@/components/settings/Layout";
import { Button } from "@/components/ui/Button";
import { Skeleton } from "@/components/ui/Skeleton";
import { loadLive } from "@/server/ModerationDashboard";
import { Empty, FILTERS, Section, Select, Fold } from "./Controls";
import { openRecord } from "./OpenRecord";

/**
 * Shows what was counted in the last minute, or why nothing is.
 */
export function LastMinute({
	counts,
	countingSince
}: {
	/**
	 * The counts, or null while AI Auto Moderation is off.
	 */
	readonly counts: DashboardLiveCounts | null;
	/**
	 * When counting started.
	 */
	readonly countingSince: number;
}) {
	if (!counts) return <Empty>Nothing is counted while AI Auto Moderation is off.</Empty>;

	const isNew = Date.now() - countingSince < 60_000;

	return (
		<>
			<dl className="grid grid-cols-4 gap-2 max-md:grid-cols-2">
				{LIVE_COUNTERS.map(counter => (
					<div
						key={counter}
						className="rounded-lg bg-card px-5 py-4 [&>dd]:mt-1 [&>dd]:text-[28px] [&>dd]:font-bold [&>dd]:tabular-nums [&>dt]:text-[15px] [&>dt]:text-muted-foreground"
					>
						<dt className="flex items-center justify-between gap-1">
							{COUNTER_NAMES[counter]}
							<HelpTip label={COUNTER_NAMES[counter]}>
								{COUNTER_HINTS[counter]}
							</HelpTip>
						</dt>
						<dd>{counts[counter].toLocaleString()}</dd>
					</div>
				))}
			</dl>
			{isNew ? (
				<p className="ml-1 text-[15px] text-muted-foreground">
					Repaint started counting less than a minute ago, so these cover only part
					of it.
				</p>
			) : null}
		</>
	);
}

/**
 * Says how content scanning stands.
 */
export function PipelineStatus({
	pipeline
}: {
	/**
	 * How it stands.
	 */
	readonly pipeline: DashboardPipeline;
}) {
	const { headline, lines, isWorking } = describePipeline(pipeline);

	return (
		<div className="rounded-lg bg-card px-5 py-4">
			<p className="flex items-center gap-2.5 text-[17px] font-semibold">
				<span
					aria-hidden="true"
					className={cn(
						"size-2.5 shrink-0 rounded-full",
						isWorking ? "bg-emerald-400" : "bg-subtle"
					)}
				/>
				{headline}
			</p>
			<ul className="mt-2 grid gap-1 pl-5 text-[15.5px] text-muted-foreground">
				{lines.map(line => (
					<li key={line}>{line}</li>
				))}
			</ul>
		</div>
	);
}

/**
 * The chart's drawing width, in its own units.
 */
const WIDTH = 1_000;

/**
 * The chart's drawing height, in its own units.
 */
const HEIGHT = 160;

/** Properties for the activity chart. */
interface ActivityChartProps {
	/** The seconds or minutes there are, the oldest first. */
	readonly points: readonly DashboardLivePoint[];

	/** What to draw. */
	readonly counter: DashboardLiveCounter;

	/** How long each bar covers, in milliseconds. */
	readonly stepMs: number;

	/** How far back the chart goes, in milliseconds. */
	readonly windowMs: number;

	/** The current time, in milliseconds since 1970. */
	readonly now: number;
}

/**
 * Draws one count over time as thin bars, one for each second or minute, with what a bar holds on
 * hover. A step with nothing written is drawn as nothing happening.
 */
export function ActivityChart({ points, counter, stepMs, windowMs, now }: ActivityChartProps) {
	const [hovered, setHovered] = useState<number | null>(null);
	const slots = Math.max(1, Math.round(windowMs / stepMs));
	const last = Math.floor(now / stepMs) * stepMs;
	const first = last - (slots - 1) * stepMs;
	const byTime = new Map(points.map(point => [point.at, point.counts[counter]]));
	const values = Array.from(
		{ length: slots },
		(_, index) => byTime.get(first + index * stepMs) ?? 0
	);
	const highest = Math.max(1, ...values);
	const total = values.reduce((sum, value) => sum + value, 0);
	const slotWidth = WIDTH / slots;
	const barWidth = slotWidth > 4 ? slotWidth - 2 : slotWidth;
	const name = COUNTER_NAMES[counter].toLowerCase();
	const hoveredValue = hovered === null ? null : (values[hovered] ?? 0);

	return (
		<figure className="grid grid-cols-[auto_minmax(0,1fr)] gap-3 rounded-lg bg-card px-5 py-4">
			<div
				className="flex h-[160px] flex-col justify-between text-right text-[14.5px] text-subtle tabular-nums"
				aria-hidden="true"
			>
				<span>{highest.toLocaleString()}</span>
				<span>0</span>
			</div>
			<div className="relative min-w-0">
				<svg
					viewBox={`0 0 ${WIDTH} ${HEIGHT}`}
					preserveAspectRatio="none"
					className="block h-[160px] w-full"
					role="img"
					aria-label={`${COUNTER_NAMES[counter]}: ${total.toLocaleString()} in all, at most ${highest.toLocaleString()} in one ${stepMs === 1_000 ? "second" : "minute"}.`}
					onPointerMove={event => {
						const box = event.currentTarget.getBoundingClientRect();
						const index = Math.floor(
							((event.clientX - box.left) / box.width) * slots
						);

						setHovered(Math.min(slots - 1, Math.max(0, index)));
					}}
					onPointerLeave={() => setHovered(null)}
				>
					<line
						className="stroke-white/15"
						strokeWidth={2}
						vectorEffect="non-scaling-stroke"
						x1={0}
						x2={WIDTH}
						y1={HEIGHT}
						y2={HEIGHT}
					/>
					{values.map((value, index) => {
						const height = value
							? Math.max(2, (value / highest) * (HEIGHT - 4))
							: 0;

						return height ? (
							<rect
								key={index}
								className={cn(
									"fill-primary transition-opacity duration-100",
									index === hovered ? "opacity-100" : "opacity-75"
								)}
								x={index * slotWidth}
								y={HEIGHT - height}
								width={barWidth}
								height={height}
							/>
						) : null;
					})}
				</svg>
				{hovered !== null && hoveredValue !== null ? (
					<div
						className="pointer-events-none absolute top-2 z-10 grid -translate-x-1/2 gap-0.5 rounded-md bg-popover px-3 py-2 text-[14.5px] whitespace-nowrap shadow-[0_8px_24px_rgb(0_0_0/0.4)] [&>span]:text-muted-foreground"
						style={{ left: `${((hovered + 0.5) / slots) * 100}%` }}
						role="status"
					>
						<strong>{hoveredValue.toLocaleString()}</strong> {name}
						<span>{formatStep(first + hovered * stepMs, stepMs)}</span>
					</div>
				) : null}
				<div
					className="mt-1.5 flex justify-between text-[14.5px] text-subtle tabular-nums"
					aria-hidden="true"
				>
					<span>{formatStep(first, stepMs)}</span>
					<span>{formatStep(last, stepMs)}</span>
				</div>
			</div>
		</figure>
	);
}

/**
 * Names a second or minute.
 *
 * @param at When it starts.
 * @param stepMs How long it is.
 * @returns The time, to the second or the minute.
 */
function formatStep(at: number, stepMs: number): string {
	return new Date(at).toLocaleTimeString(undefined, {
		hour: "2-digit",
		minute: "2-digit",
		second: stepMs === 1_000 ? "2-digit" : undefined
	});
}

/**
 * How often the page reads again, in milliseconds.
 */
const POLL_MS = 5_000;

/** Properties for the Live page. */
interface LivePageProps {
	/** The server. */
	readonly guildId: string;

	/** The page's choices, from its address. */
	readonly search: LiveSearch;
}

/**
 * Shows what AI Auto Moderation sees as it happens: the last minute's counts, activity over time,
 * the busiest channels, how scanning stands, and the newest signals. It reads again every few
 * seconds while it's visible, and holds no content.
 */
export function LivePage({ guildId, search }: LivePageProps) {
	const load = useServerFn(loadLive);
	const navigate = useNavigate({ from: "/moderation/$guildId/live" });
	const history = useLiveHistory();
	const page = search.page ?? 1;
	const range = RANGE_INFO[search.range ?? "5m"];
	const counter = search.show ?? "messages";
	const polled = usePolled(
		() =>
			load({
				data: {
					guildId,
					query: {
						source: search.source,
						channelId: search.channel,
						page,
						after: history.after()
					}
				}
			}),
		POLL_MS,
		JSON.stringify([guildId, search.source, search.channel, page]),
		"Could not load Live."
	);
	const live = useNames(guildId, polled.value);

	useEffect(() => {
		if (polled.value) history.take(polled.value);
	}, [polled.value]);

	/**
	 * Changes the address's search, going back to the feed's first page unless told not to.
	 */
	const update = (changes: Partial<LiveSearch>, keepsPage = false) => {
		void navigate({
			search: previous => ({
				...previous,
				...changes,
				...(keepsPage ? {} : { page: undefined })
			}),
			replace: true
		});
	};

	if (!live)
		return polled.error ? (
			<p
				role="alert"
				className="rounded-lg bg-destructive/15 px-5 py-3.5 text-[15.5px] text-destructive duration-200 animate-in fade-in"
			>
				{polled.error}
			</p>
		) : (
			<LiveSkeleton />
		);

	const pages = Math.max(1, Math.ceil(live.feed.total / live.feed.pageSize));
	const points = range.stepMs === 1_000 ? history.seconds : history.minutes;

	return (
		<>
			<Fold>
				{polled.error ? (
					<p
						role="alert"
						className="rounded-lg bg-destructive/15 px-5 py-3.5 text-[15.5px] text-destructive duration-200 animate-in fade-in"
					>
						{polled.error} Showing what was read last.
					</p>
				) : null}
			</Fold>
			{live.isOn ? null : (
				<p className="rounded-lg bg-destructive/15 px-5 py-3.5 text-[15.5px] text-destructive duration-200 animate-in fade-in">
					AI Auto Moderation is off, so nothing is counted and no signals arrive.
				</p>
			)}
			{live.peaks.map(peak => (
				<p
					key={`${peak.words}:${peak.startedAt}`}
					className="mb-6 rounded-lg bg-destructive/15 px-5 py-3.5 text-[15.5px] text-destructive duration-200 animate-in fade-in"
				>
					{peak.words} Since{" "}
					{new Date(peak.startedAt).toLocaleTimeString([], {
						hour: "2-digit",
						minute: "2-digit"
					})}
					.
				</p>
			))}
			<Section
				title="Last minute"
				counter={
					<span className="text-[15px] text-subtle">Updates every 5 seconds</span>
				}
			>
				<LastMinute counts={live.lastMinute} countingSince={live.countingSince} />
			</Section>
			<Section title="Activity">
				<div className={FILTERS}>
					<Select
						label="Show"
						value={counter}
						options={LIVE_COUNTERS.map(entry => ({
							value: entry,
							label: COUNTER_NAMES[entry]
						}))}
						onChange={show =>
							update(
								{ show: LIVE_COUNTERS.find(entry => entry === show) },
								true
							)
						}
					/>
					<Select
						label="Range"
						value={search.range ?? "5m"}
						options={LIVE_RANGES.map(entry => ({
							value: entry,
							label: RANGE_INFO[entry].label
						}))}
						onChange={value =>
							update(
								{ range: LIVE_RANGES.find(entry => entry === value) },
								true
							)
						}
					/>
				</div>
				{live.history ? (
					<ActivityChart
						points={points}
						counter={counter}
						stepMs={range.stepMs}
						windowMs={Math.min(
							range.windowMs,
							range.stepMs === 1_000
								? live.kept.secondMinutes * 60_000
								: live.kept.minuteHours * 3_600_000
						)}
						now={history.now}
					/>
				) : (
					<Empty>
						The history couldn't be read just now. That doesn't mean nothing
						happened.
					</Empty>
				)}
				<p className="ml-1 text-[15px] text-muted-foreground">
					Your plan keeps {live.kept.secondMinutes} minutes by second and{" "}
					{live.kept.minuteHours} hours by minute. Seconds are kept only while
					someone has this page open.
				</p>
			</Section>
			<Section title="Busiest channels">
				<ChannelBoard
					live={live}
					onPick={channel => update({ channel: channel ?? undefined })}
					picked={search.channel}
				/>
				<p className="ml-1 text-[15px] text-muted-foreground">
					Hot channels are busier than usual. Show its signals limits Newest signals,
					below, to that channel.
				</p>
			</Section>
			<Section title="Content scanning">
				<PipelineStatus pipeline={live.pipeline} />
			</Section>
			<Section
				title="Newest signals"
				counter={
					<span className="text-[15px] text-subtle">
						{live.feed.total} of the newest {live.feed.reach.toLocaleString()}
					</span>
				}
			>
				<div className={FILTERS}>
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
					{search.channel ? (
						<Button
							variant="secondary"
							className="rounded-md"
							onClick={() => update({ channel: undefined })}
						>
							Show signals from every channel
						</Button>
					) : null}
				</div>
				<div
					className="grid grid-cols-[minmax(0,1fr)] gap-2 transition-opacity duration-200 aria-busy:opacity-60"
					aria-busy={polled.isLoading}
				>
					{live.feed.signals.length ? null : (
						<p className="rounded-lg bg-card px-5 py-4 text-[15.5px] text-muted-foreground">
							{search.source || search.channel
								? "No recent signals match these filters."
								: "No signals yet."}
						</p>
					)}
					{live.feed.signals.map(signal => (
						<div
							key={signal.id}
							className="flex items-center gap-x-4 gap-y-1.5 rounded-lg bg-card px-5 py-3.5 duration-200 animate-in fade-in fill-mode-backwards max-sm:flex-wrap max-sm:px-4"
						>
							<SignalRow signal={signal} />
						</div>
					))}
				</div>
				{pages > 1 ? (
					<nav
						className="mt-1 flex items-center justify-end gap-3 text-[15px] text-muted-foreground"
						aria-label="Pages"
					>
						<Button
							variant="secondary"
							className="rounded-md"
							disabled={live.feed.page <= 1}
							onClick={() => update({ page: live.feed.page - 1 }, true)}
						>
							Previous
						</Button>
						<span>
							Page {live.feed.page} of {pages}
						</span>
						<Button
							variant="secondary"
							className="rounded-md"
							disabled={live.feed.page >= pages}
							onClick={() => update({ page: live.feed.page + 1 }, true)}
						>
							Next
						</Button>
					</nav>
				) : null}
			</Section>
		</>
	);
}

/**
 * Keeps the seconds and minutes read so far, so each read asks only for later ones.
 *
 * @returns The series, the time of the newest read, and how to take in a read.
 */
function useLiveHistory() {
	const [series, setSeries] = useState<{
		readonly seconds: readonly DashboardLivePoint[];
		readonly minutes: readonly DashboardLivePoint[];
		readonly now: number;
	}>({ seconds: [], minutes: [], now: Date.now() });
	const after = useRef({ second: 0, minute: 0 });

	return {
		...series,
		after: () => after.current,
		take: (live: DashboardLive) => {
			const now = Date.now();
			const read = live.history;

			if (!read) {
				setSeries(previous => ({ ...previous, now }));
				return;
			}

			const seconds = merge(
				series.seconds,
				read.seconds,
				now - live.kept.secondMinutes * 60_000
			);
			const minutes = merge(
				series.minutes,
				read.minutes,
				now - live.kept.minuteHours * 3_600_000
			);

			after.current = {
				second: seconds.at(-1)?.at ?? after.current.second,
				minute: minutes.at(-1)?.at ?? after.current.minute
			};
			setSeries({ seconds, minutes, now });
		}
	};
}

/**
 * Adds newly read points to those held, dropping what's past what the plan keeps.
 *
 * @param held The points held, the oldest first.
 * @param read The points read.
 * @param since The oldest time kept.
 * @returns The points, the oldest first.
 */
function merge(
	held: readonly DashboardLivePoint[],
	read: readonly DashboardLivePoint[],
	since: number
): DashboardLivePoint[] {
	const byTime = new Map(held.map(point => [point.at, point]));

	for (const point of read) byTime.set(point.at, point);

	return [...byTime.values()]
		.filter(point => point.at >= since)
		.sort((left, right) => left.at - right.at);
}

/**
 * Lists the busiest channels, hot ones first. A channel's name filters the feed to it.
 */
function ChannelBoard({
	live,
	picked,
	onPick
}: {
	/**
	 * The page.
	 */
	readonly live: DashboardLive;
	/**
	 * The channel the feed shows, if any.
	 */
	readonly picked: string | undefined;
	/**
	 * Filters the feed to a channel, or to every channel.
	 */
	readonly onPick: (channelId: string | null) => void;
}) {
	if (!live.channels.length) return <Empty>No channel has had anything happen lately.</Empty>;

	const isSampled = live.channels.some(row => row.sampledPercent !== null);

	return (
		<div className="figures rounded-lg bg-card">
			<table>
				<thead>
					<tr>
						<th scope="col">Channel</th>
						<th scope="col">Messages, last minute</th>
						<th scope="col">Scanned, 5 minutes</th>
						<th scope="col">Signals, 5 minutes</th>
						<th scope="col">Signals, 15 minutes</th>
						{isSampled ? (
							<th scope="col" title="The share of its messages sampling scans">
								Sampled
							</th>
						) : null}
						<th scope="col">
							<span className="sr-only">Filter Newest signals</span>
						</th>
					</tr>
				</thead>
				<tbody>
					{live.channels.map(row => (
						<tr
							key={row.channel.id}
							className={row.isHot ? "bg-amber-400/[0.06]" : undefined}
						>
							<th scope="row" className="!font-semibold !text-foreground">
								{formatChannel(row.channel)}
								{row.isHot ? (
									<span className="ml-2 rounded-sm bg-amber-400/15 px-1.5 py-0.5 text-[14.5px] font-bold text-amber-300">
										Hot
									</span>
								) : null}
							</th>
							<td data-label="Messages, 1 min">{row.messages1m}</td>
							<td data-label="Scanned, 5 min">{row.scanned5m}</td>
							<td data-label="Signals, 5 min">{row.signals5m}</td>
							<td data-label="Signals, 15 min">{row.signals15m}</td>
							{isSampled ? (
								<td data-label="Sampled">
									{row.sampledPercent === null
										? "None"
										: `${row.sampledPercent}%`}
								</td>
							) : null}
							<td className="text-right">
								<Button
									size="sm"
									variant={
										picked === row.channel.id
											? "default"
											: "secondary"
									}
									className="rounded-md"
									aria-pressed={picked === row.channel.id}
									onClick={() =>
										onPick(
											picked === row.channel.id
												? null
												: row.channel.id
										)
									}
								>
									{picked === row.channel.id
										? "Showing its signals"
										: "Show its signals"}
								</Button>
							</td>
						</tr>
					))}
				</tbody>
			</table>
		</div>
	);
}

/**
 * One signal of the feed: its kind, who and where, how sure, and its case.
 */
export function SignalRow({
	signal
}: {
	/**
	 * The signal.
	 */
	readonly signal: DashboardLiveSignal;
}) {
	const details = [
		SOURCE_NAMES[signal.mark.source],
		signal.member ? formatPerson(signal.member) : null,
		signal.channel ? `In ${formatChannel(signal.channel)}` : null,
		`${Math.round(signal.confidence * 100)}% sure${signal.isFallback ? ", from the fallback model" : ""}`
	].filter(part => part !== null);

	return (
		<>
			<span className="grid min-w-0 flex-1 gap-0.5 [&>span]:wrap-anywhere [&>span]:text-[15px] [&>span]:text-muted-foreground [&>strong]:wrap-anywhere sm:[&>strong]:truncate [&>strong]:text-[16.5px] [&>strong]:font-semibold">
				<strong>{signal.label}</strong>
				<span>{details.join(", ")}</span>
				{signal.case ? (
					<span>
						<Link
							className="font-semibold text-foreground underline decoration-white/30 underline-offset-4 transition-colors hover:decoration-white"
							to="."
							search={(previous: Record<string, unknown>) => ({
								...previous,
								...openRecord("case", signal.case!.id)
							})}
							resetScroll={false}
							aria-haspopup="dialog"
						>
							View case
						</Link>{" "}
						({STATUS_NAMES[signal.case.status]})
					</span>
				) : null}
			</span>
			<span className="shrink-0 text-[14.5px] text-subtle max-sm:basis-full">
				<time dateTime={new Date(signal.at).toISOString()}>
					{formatTime(signal.at)}
				</time>
			</span>
		</>
	);
}

function LiveSkeleton() {
	return (
		<div aria-busy="true" aria-label="Loading Live" className="grid gap-7">
			<div className="grid grid-cols-4 gap-2 max-md:grid-cols-2">
				{Array.from({ length: 4 }, (_, index) => (
					<Skeleton key={index} className="h-[92px] rounded-lg bg-card" />
				))}
			</div>
			<Skeleton className="h-[214px] rounded-lg bg-card" />
			<Skeleton className="h-40 rounded-lg bg-card" />
		</div>
	);
}
