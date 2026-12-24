import { useNavigate } from "@tanstack/react-router";
import { useServerFn } from "@tanstack/react-start";
import { useEffect, useRef, useState, type ReactNode } from "react";
import {
	MODERATION_ACTION_LABELS,
	MODERATION_SOURCE_LABELS,
	STATISTICS_PERIODS,
	falsePositiveShare,
	typicalReview,
	type DashboardModerationAction,
	type DashboardModerationSource,
	type DashboardModerationStatistics,
	type DashboardOutcomeStatistics,
	type DashboardStatistics,
	type DashboardStatisticsDays
} from "@repaint/dashboard-contracts";
import { Skeleton } from "@/components/ui/Skeleton";
import { AUTOMATIC_MODERATION, formatPerson, tabulateModeration } from "@/lib/ModerationDashboard";
import { useNames } from "@/lib/Names";
import { loadStatistics } from "@/server/ModerationDashboard";
import { Empty, Section, Select, Fold } from "./Controls";

/**
 * Properties for the Statistics page.
 */
interface StatisticsPageProps {
	/** The server. */
	readonly guildId: string;

	/** The period, in days. */
	readonly days: DashboardStatisticsDays;
}

/**
 * One row of a figures table: its first cell names it.
 */
interface FigureRow {
	/** A key unique within the table. */
	readonly key: string;

	/** The cells, the name first. */
	readonly cells: readonly ReactNode[];
}

/**
 * The Statistics page: which flows need tuning, how the reports and ban requests made in the
 * period went, and, for those who can change settings, what each moderator did.
 *
 * @param props The server and period.
 * @returns The page.
 */
export function StatisticsPage({ guildId, days }: StatisticsPageProps) {
	const load = useServerFn(loadStatistics);
	const navigate = useNavigate({ from: "/moderation/$guildId/statistics" });
	const [loaded, setStatistics] = useState<DashboardStatistics | null>(null);
	const statistics = useNames(guildId, loaded);
	const [loading, setLoading] = useState(true);
	const [error, setError] = useState<string | null>(null);
	const request = useRef(0);

	useEffect(() => {
		const current = ++request.current;

		setLoading(true);
		setError(null);
		load({ data: { guildId, days } })
			.then(result => {
				if (current === request.current) setStatistics(result);
			})
			.catch((failure: unknown) => {
				if (current === request.current)
					setError(
						failure instanceof Error
							? failure.message
							: "Could not load the statistics."
					);
			})
			.finally(() => {
				if (current === request.current) setLoading(false);
			});
	}, [guildId, days]);

	if (!statistics)
		return error ? (
			<p
				role="alert"
				className="rounded-[10px] bg-destructive/15 px-5 py-3.5 text-[15.5px] text-destructive duration-200 animate-in fade-in"
			>
				{error}
			</p>
		) : (
			<Skeleton
				aria-label="Loading the statistics"
				className="h-96 rounded-[10px] bg-card"
			/>
		);

	const { flows, kinds, reports, banRequests, moderation } = statistics;

	return (
		<div
			aria-busy={loading}
			className="transition-opacity duration-200 animate-in fade-in aria-busy:opacity-60"
		>
			<Fold>
				{error ? (
					<p
						role="alert"
						className="rounded-[10px] bg-destructive/15 px-5 py-3.5 text-[15.5px] text-destructive duration-200 animate-in fade-in"
					>
						{error} Showing what was read last.
					</p>
				) : null}
			</Fold>
			<div className="mb-3 flex flex-wrap items-center gap-2">
				<Select
					label="Period"
					value={String(days)}
					options={STATISTICS_PERIODS.map(entry => ({
						value: String(entry),
						label: `Last ${entry} days`
					}))}
					onChange={value =>
						void navigate({
							search: {
								days: STATISTICS_PERIODS.find(
									entry => String(entry) === value
								)
							},
							replace: true,
							resetScroll: false
						})
					}
				/>
			</div>
			<Section title="Flows">
				{statistics.keptDays === 0 ? (
					<Empty>
						This server keeps no daily totals, so there are no flow figures. Turn
						them on under AI Auto Moderation's Review settings.
					</Empty>
				) : flows.length ? (
					<Figures
						head={[
							"Flow",
							"Opened",
							"Closed by itself",
							"Confirmed",
							"False positive",
							"False positive rate",
							"Expired",
							"Moved away",
							"Typical time to review"
						]}
						rows={flows.map(flow => ({
							key: flow.flowId,
							cells: [
								flow.isRemoved ? `${flow.name} (removed)` : flow.name,
								formatCount(flow.opened),
								formatCount(flow.closedByItself),
								formatCount(flow.confirmed),
								formatCount(flow.falsePositive),
								formatShare(falsePositiveShare(flow)),
								formatCount(flow.expired),
								formatCount(flow.moved),
								typicalReview(flow.reviewed) ?? "-"
							]
						}))}
					/>
				) : (
					<Empty>No case was counted in this period.</Empty>
				)}
				{statistics.keptDays && statistics.keptDays < days ? (
					<p className="ml-1 text-[15px] text-muted-foreground">
						This server keeps {statistics.keptDays} days of totals, so earlier
						days aren't counted.
					</p>
				) : null}
			</Section>
			{kinds.length ? (
				<Section title="Signal kinds">
					<Figures
						head={[
							"Kind",
							"In confirmed cases",
							"In false positives",
							"False positive rate"
						]}
						rows={kinds.map(kind => ({
							key: kind.kind,
							cells: [
								kind.label,
								formatCount(kind.confirmed),
								formatCount(kind.falsePositive),
								formatShare(falsePositiveShare(kind))
							]
						}))}
					/>
				</Section>
			) : null}
			<Section title="Reports">
				<Outcomes
					outcomes={reports}
					names={{ upheld: "upheld", notUpheld: "not upheld" }}
					noun="reports"
				/>
				{reports.automatic.length ? (
					<Figures
						head={["Closed by itself because", "Reports"]}
						rows={reports.automatic.map(entry => ({
							key: entry.reason,
							cells: [entry.reason, formatCount(entry.count)]
						}))}
					/>
				) : null}
			</Section>
			{reports.reporters.length ? (
				<>
					<Section title="Reporters">
						<Figures
							head={["Member", "Reports", "Upheld", "Not upheld"]}
							rows={reports.reporters.map(entry => ({
								key: entry.person.id,
								cells: [
									formatPerson(entry.person),
									formatCount(entry.reports),
									formatCount(entry.upheld),
									formatCount(entry.notUpheld)
								]
							}))}
						/>
					</Section>
					<Section title="Most reported">
						<Figures
							head={["Member", "Reports", "Upheld"]}
							rows={reports.reported.map(entry => ({
								key: entry.person.id,
								cells: [
									formatPerson(entry.person),
									formatCount(entry.reports),
									formatCount(entry.upheld)
								]
							}))}
						/>
					</Section>
				</>
			) : null}
			<Section title="Ban requests">
				<Outcomes
					outcomes={banRequests}
					names={{ upheld: "accepted", notUpheld: "denied" }}
					noun="ban requests"
				/>
			</Section>
			{moderation ? (
				<Moderation entries={moderation} days={days} keptDays={statistics.keptDays} />
			) : null}
			<p className="ml-1 text-[15px] text-muted-foreground">Days are UTC.</p>
		</div>
	);
}

/**
 * What each moderator did in the period, filtered by who, what and how.
 *
 * @param props The figures, the period, and how many days of them the server keeps.
 * @returns The section.
 */
function Moderation({
	entries,
	days,
	keptDays
}: {
	readonly entries: readonly DashboardModerationStatistics[];
	readonly days: number;
	readonly keptDays: number;
}) {
	const [moderator, setModerator] = useState("");
	const [action, setAction] = useState<DashboardModerationAction | "">("");
	const [source, setSource] = useState<DashboardModerationSource | "">("");
	const people = new Map(
		entries.flatMap(({ person }) => (person ? [[person.id, formatPerson(person)]] : []))
	);
	// Someone picked in one period may have done nothing in another.
	const picked = moderator === AUTOMATIC_MODERATION || people.has(moderator) ? moderator : "";
	const { actions, rows } = tabulateModeration(entries, {
		moderator: picked || undefined,
		action: action || undefined,
		source: source || undefined
	});

	if (!keptDays)
		return (
			<Section title="Moderation">
				<Empty>
					This server keeps no daily totals, so what moderators do isn't counted.
					Turn them on under AI Auto Moderation's Review settings.
				</Empty>
			</Section>
		);

	return (
		<Section
			title="Moderation"
			action={
				<>
					<Select
						label="Moderator"
						value={picked}
						options={[
							{ value: "", label: "Everyone" },
							{ value: AUTOMATIC_MODERATION, label: "Automatic actions" },
							...[...people]
								.map(([value, label]) => ({ value, label }))
								.sort((first, second) =>
									first.label.localeCompare(second.label)
								)
						]}
						onChange={setModerator}
					/>
					<Select
						label="Action"
						value={action}
						options={[
							{ value: "", label: "Every action" },
							...Object.entries(MODERATION_ACTION_LABELS).map(
								([value, label]) => ({
									value: value as DashboardModerationAction,
									label
								})
							)
						]}
						onChange={value => setAction(value as DashboardModerationAction | "")}
					/>
					<Select
						label="How"
						value={source}
						options={[
							{ value: "", label: "Every way" },
							...Object.entries(MODERATION_SOURCE_LABELS).map(
								([value, label]) => ({
									value: value as DashboardModerationSource,
									label
								})
							)
						]}
						onChange={value => setSource(value as DashboardModerationSource | "")}
					/>
				</>
			}
		>
			{rows.length ? (
				<Figures
					head={[
						"Moderator",
						...actions.map(name => MODERATION_ACTION_LABELS[name])
					]}
					rows={rows.map(row => ({
						key: row.key,
						cells: [
							row.person ? formatPerson(row.person) : "Automatic actions",
							...row.counts.map(formatCount)
						]
					}))}
				/>
			) : (
				<Empty>
					{entries.length
						? "Nothing in this period matches these filters."
						: "Nothing was counted in this period."}
				</Empty>
			)}
			<p className="ml-1 text-[15px] text-muted-foreground">
				Shown only to those who can change settings. Deleting an infraction doesn't
				lower these counts: it's counted as deleted, for whoever deleted it.
				{keptDays < days ? ` This server keeps ${keptDays} days of totals.` : null}
			</p>
		</Section>
	);
}

/**
 * A table of figures, each row named by its first cell.
 *
 * @param props The column titles and rows.
 * @returns The table.
 */
function Figures({
	head,
	rows
}: {
	readonly head: readonly string[];
	readonly rows: readonly FigureRow[];
}) {
	return (
		<div className="overflow-x-auto rounded-[10px] bg-card">
			<table className="w-full text-[15px] tabular-nums [&_tbody_tr]:border-t [&_tbody_tr]:border-white/[0.06] [&_td]:px-4 [&_td]:py-2.5 [&_th]:px-4 [&_th]:py-2.5 max-sm:[&_td]:px-3 max-sm:[&_th]:px-3 [&_th]:text-left [&_th]:font-semibold [&_th]:text-muted-foreground">
				<thead>
					<tr>
						{head.map(title => (
							<th key={title} scope="col">
								{title}
							</th>
						))}
					</tr>
				</thead>
				<tbody>
					{rows.map(row => (
						<tr key={row.key}>
							{row.cells.map((cell, index) =>
								index ? (
									<td key={head[index]}>{cell}</td>
								) : (
									<th key={head[index]} scope="row">
										{cell}
									</th>
								)
							)}
						</tr>
					))}
				</tbody>
			</table>
		</div>
	);
}

/**
 * How what was made in the period stands, with a bar for each day.
 *
 * @param props The figures, what their outcomes are called, and what they are.
 * @returns The summary.
 */
function Outcomes({
	outcomes,
	names,
	noun
}: {
	readonly outcomes: DashboardOutcomeStatistics;
	readonly names: { readonly upheld: string; readonly notUpheld: string };
	readonly noun: string;
}) {
	if (!outcomes.total) return <Empty>No {noun} were made in this period.</Empty>;

	const totals = [
		`${formatCount(outcomes.total)} ${noun}`,
		`${formatCount(outcomes.upheld)} ${names.upheld}`,
		`${formatCount(outcomes.notUpheld)} ${names.notUpheld}`,
		`${formatCount(outcomes.byItself)} closed by themselves`,
		`${formatCount(outcomes.waiting)} waiting`
	];
	const made = outcomes.days.map(day => day.upheld + day.notUpheld + day.byItself + day.waiting);
	const tallest = Math.max(1, ...made);

	return (
		<>
			<dl className="grid grid-cols-4 gap-2 max-md:grid-cols-2">
				<div className="rounded-[10px] bg-card px-5 py-4 [&>dd]:mt-1 [&>dd]:text-[28px] [&>dd]:font-bold [&>dd]:tabular-nums [&>dt]:text-[15px] [&>dt]:text-muted-foreground">
					<dt>Made</dt>
					<dd>{formatCount(outcomes.total)}</dd>
				</div>
				<div className="rounded-[10px] bg-card px-5 py-4 [&>dd]:mt-1 [&>dd]:text-[28px] [&>dd]:font-bold [&>dd]:tabular-nums [&>dt]:text-[15px] [&>dt]:text-muted-foreground">
					<dt>{capitalize(names.upheld)}</dt>
					<dd>{formatCount(outcomes.upheld)}</dd>
				</div>
				<div className="rounded-[10px] bg-card px-5 py-4 [&>dd]:mt-1 [&>dd]:text-[28px] [&>dd]:font-bold [&>dd]:tabular-nums [&>dt]:text-[15px] [&>dt]:text-muted-foreground">
					<dt>{capitalize(names.notUpheld)}</dt>
					<dd>{formatCount(outcomes.notUpheld)}</dd>
				</div>
				<div className="rounded-[10px] bg-card px-5 py-4 [&>dd]:mt-1 [&>dd]:text-[28px] [&>dd]:font-bold [&>dd]:tabular-nums [&>dt]:text-[15px] [&>dt]:text-muted-foreground">
					<dt>Closed by themselves</dt>
					<dd>{formatCount(outcomes.byItself)}</dd>
				</div>
				<div className="rounded-[10px] bg-card px-5 py-4 [&>dd]:mt-1 [&>dd]:text-[28px] [&>dd]:font-bold [&>dd]:tabular-nums [&>dt]:text-[15px] [&>dt]:text-muted-foreground">
					<dt>Waiting</dt>
					<dd>{formatCount(outcomes.waiting)}</dd>
				</div>
				<div className="rounded-[10px] bg-card px-5 py-4 [&>dd]:mt-1 [&>dd]:text-[28px] [&>dd]:font-bold [&>dd]:tabular-nums [&>dt]:text-[15px] [&>dt]:text-muted-foreground">
					<dt>Typical decision</dt>
					<dd>{formatDuration(outcomes.medianReviewMs)}</dd>
				</div>
			</dl>
			<div
				className="mt-2 flex h-20 items-end gap-0.5 rounded-[10px] bg-card px-5 py-3 data-dense:gap-0 [&>span]:min-h-0.5 [&>span]:flex-1 [&>span]:rounded-t-[3px] [&>span]:bg-primary/75 [&>span]:transition-colors [&>span:hover]:bg-primary"
				// A year's bars leave no room for gaps.
				data-dense={outcomes.days.length > 90 || undefined}
				role="img"
				aria-label={`${capitalize(noun)} made each day. ${totals.join(", ")}.`}
			>
				{outcomes.days.map((day, index) => (
					<span
						key={day.day}
						title={`${day.day}: ${formatCount(made[index] ?? 0)}`}
						style={{ height: `${((made[index] ?? 0) / tallest) * 100}%` }}
					/>
				))}
			</div>
		</>
	);
}

/**
 * Writes a count.
 *
 * @param value The count.
 * @returns The count, with separators.
 */
function formatCount(value: number): string {
	return value.toLocaleString("en-US");
}

/**
 * Writes a share as a percentage.
 *
 * @param value The share, from 0 to 1.
 * @returns The percentage, or a dash without one.
 */
function formatShare(value: number | null): string {
	return value === null ? "-" : `${Math.round(value * 100)}%`;
}

/**
 * Writes a length of time in its largest whole unit.
 *
 * @param ms The time, in milliseconds.
 * @returns The time, or a dash without one.
 */
function formatDuration(ms: number | null): string {
	if (ms === null) return "-";

	const minutes = ms / 60_000;

	if (minutes < 1) return "Under a minute";
	if (minutes < 90) return `${Math.round(minutes)} min`;

	const hours = minutes / 60;

	return hours < 36 ? `${Math.round(hours)} h` : `${Math.round(hours / 24)} days`;
}

/**
 * Capitalizes a phrase's first letter.
 *
 * @param text The phrase.
 * @returns The phrase.
 */
function capitalize(text: string): string {
	return text.charAt(0).toUpperCase() + text.slice(1);
}
