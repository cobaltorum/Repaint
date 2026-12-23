import {
	Link,
	createFileRoute,
	redirect,
	useLocation,
	useNavigate,
	useSearch
} from "@tanstack/react-router";
import { useServerFn } from "@tanstack/react-start";
import {
	Activity,
	ArrowLeft,
	BarChart3,
	FileCheck,
	Inbox,
	LayoutDashboard,
	ScrollText,
	Search,
	Users,
	type LucideIcon
} from "lucide-react";
import { useEffect, useState } from "react";
import type { DashboardStatisticsDays } from "@repaint/dashboard-contracts";
import { toast } from "sonner";
import { PageHeader } from "@/components/settings/Layout";
import { SidebarColumn, ViewSwitch, useDashboardEntrance } from "@/components/Shell";
import { cn } from "@/lib/Utils";
import type {
	AuditSearch,
	CaseSearch,
	EvidenceSearch,
	LiveSearch,
	MemberSearch,
	OpenRecordSearch
} from "@/lib/ModerationDashboard";
import { AuditLogPage } from "@/pages/moderation-dashboard/AuditLogPage";
import { CasesPage } from "@/pages/moderation-dashboard/CasesPage";
import { EvidencePage } from "@/pages/moderation-dashboard/EvidencePage";
import { LivePage } from "@/pages/moderation-dashboard/LivePage";
import { MembersPage } from "@/pages/moderation-dashboard/MembersPage";
import { NOTHING_OPEN, OpenRecordDialogs } from "@/pages/moderation-dashboard/OpenRecord";
import { OverviewPage } from "@/pages/moderation-dashboard/OverviewPage";
import { StatisticsPage } from "@/pages/moderation-dashboard/StatisticsPage";
import { AgeConfirmationContext } from "@/pages/moderation-dashboard/AgeConfirmation";
import { loadAgeConfirmation, loadModeration, withdrawAge } from "@/server/ModerationDashboard";

/**
 * A server's moderation dashboard: its own sidebar, the open page's header, and the page.
 */
export const Route = createFileRoute("/_app/moderation/$guildId")({
	loader: async ({ params }) => {
		const moderation = await loadModeration({ data: { guildId: params.guildId } });

		if (moderation.isLocked) {
			if (moderation.server.canEditSettings)
				throw redirect({
					to: "/$guildId/$page",
					params: { guildId: params.guildId, page: "commands" }
				});

			throw new Error(
				"Repaint is locked in this server until someone who can change its settings syncs the command permissions from v1."
			);
		}

		return moderation;
	},
	component: ModerationLayout
});

/**
 * One of the moderation dashboard's pages.
 */
interface ModerationPage {
	/** The last part of its address, empty for the Overview. */
	readonly slug: string;
	readonly to:
		| "/moderation/$guildId"
		| "/moderation/$guildId/$view"
		| "/moderation/$guildId/live"
		| "/moderation/$guildId/members"
		| "/moderation/$guildId/statistics"
		| "/moderation/$guildId/evidence"
		| "/moderation/$guildId/audit";
	readonly title: string;
	readonly icon: LucideIcon;
	readonly description: string;
}

/**
 * The moderation dashboard's pages, in the order the sidebar lists them.
 */
const PAGES: readonly ModerationPage[] = [
	{
		slug: "",
		to: "/moderation/$guildId",
		title: "Overview",
		icon: LayoutDashboard,
		description:
			"Whether anything needs a moderator right now. Auto-updates every 15 seconds."
	},
	{
		slug: "queue",
		to: "/moderation/$guildId/$view",
		title: "Queue",
		icon: Inbox,
		description:
			"What waits for a moderator: AI Auto Moderation cases, the highest score first, then member reports and ban requests. Open one to review it here or in Discord."
	},
	{
		slug: "live",
		to: "/moderation/$guildId/live",
		title: "Live",
		icon: Activity,
		description:
			"What AI Auto Moderation sees as it happens: messages, scans, signals, and the busiest channels. Nothing here shows what a message said."
	},
	{
		slug: "cases",
		to: "/moderation/$guildId/$view",
		title: "Cases",
		icon: Search,
		description:
			"Every AI Auto Moderation case your server keeps, open or closed. Filter by member, flow, source, outcome, or the days they opened."
	},
	{
		slug: "members",
		to: "/moderation/$guildId/members",
		title: "Members",
		icon: Users,
		description:
			"Find a member, in the server or gone, and see what your server keeps about them. Nothing here changes anything."
	},
	{
		slug: "evidence",
		to: "/moderation/$guildId/evidence",
		title: "Evidence",
		icon: FileCheck,
		description:
			"Links and text moderators attached to infractions, the newest first. Links open in a new tab and are never previewed here."
	},
	{
		slug: "statistics",
		to: "/moderation/$guildId/statistics",
		title: "Statistics",
		icon: BarChart3,
		description:
			"Which flows need tuning, and how reports and ban requests went. Flow figures come from daily totals, kept after cases are cleaned up."
	},
	{
		slug: "audit",
		to: "/moderation/$guildId/audit",
		title: "Audit log",
		icon: ScrollText,
		description:
			"Moderation actions taken in this server, by moderators, AI Auto Moderation, automod, and Repaint, the newest first. Export what matches as a CSV file."
	}
];

/**
 * The pages in the sidebar's order, so a switch knows which way it's going.
 */
const ORDER = PAGES.map(entry => entry.slug || "overview");

const NAV_LINK =
	"flex h-[46px] items-center gap-3 rounded-xl px-3 text-[16.5px] font-medium text-sidebar-foreground transition-colors duration-150 not-aria-[current=page]:hover:bg-white/[0.04] hover:text-foreground";

function ModerationLayout() {
	const { server, csrfToken } = Route.useLoaderData();
	const entrance = useDashboardEntrance("moderation");
	const { pathname } = useLocation();
	const search = useSearch({ strict: false });
	const readAge = useServerFn(loadAgeConfirmation);
	const withdraw = useServerFn(withdrawAge);
	const [confirmedAt, setConfirmedAt] = useState<number | null | undefined>(undefined);
	const [isWithdrawing, setWithdrawing] = useState(false);
	const slug = pathname.replace(/\/$/, "").split("/")[3] ?? "";
	const page = PAGES.find(entry => entry.slug === slug) ?? PAGES[0]!;

	useEffect(() => {
		readAge()
			.then(result => setConfirmedAt(result.confirmedAt))
			.catch(() => setConfirmedAt(null));
	}, []);

	const withdrawConfirmation = async () => {
		setWithdrawing(true);
		try {
			await withdraw({ data: { csrfToken } });
			setConfirmedAt(null);
			toast.success("Age confirmation withdrawn. Flagged content asks for it again.");
		} catch (failure) {
			toast.error(failure instanceof Error ? failure.message : "Could not withdraw it.");
		} finally {
			setWithdrawing(false);
		}
	};

	return (
		<AgeConfirmationContext.Provider value={{ confirmedAt, setConfirmedAt }}>
			<div className="grid min-h-[calc(100dvh-63px)] grid-cols-[max(304px,calc((100%-1320px)/2+304px))_minmax(0,1fr)] max-md:grid-cols-1">
				<SidebarColumn title={page.title} className={entrance.sidebar}>
					<span className="mx-3 mb-1.5 text-[13.5px] font-bold tracking-[0.06em] text-subtle uppercase">
						Moderation
					</span>
					<nav aria-label="Moderation" className="grid gap-[3px]">
						{PAGES.map(entry => (
							<Link
								key={entry.slug}
								to={entry.to}
								params={{ guildId: server.id, view: entry.slug }}
								search={{}}
								resetScroll={false}
								activeOptions={{ exact: true, includeSearch: false }}
								aria-current={entry === page ? "page" : undefined}
								className={`${NAV_LINK} aria-[current=page]:bg-sidebar-accent aria-[current=page]:font-semibold aria-[current=page]:!text-white`}
							>
								<entry.icon
									className="size-[21px] text-white"
									aria-hidden="true"
								/>
								{entry.title}
							</Link>
						))}
					</nav>
					{server.canEditSettings ? (
						<Link
							to="/$guildId"
							params={{ guildId: server.id }}
							className="group mx-3 mt-5 flex items-center gap-2 text-[15.5px] font-semibold text-primary transition-colors duration-150 hover:text-[#c9cdfb]"
						>
							<ArrowLeft
								className="size-[18px] transition-transform duration-150 group-hover:-translate-x-0.5"
								aria-hidden="true"
							/>
							Back to server settings
						</Link>
					) : null}
					{confirmedAt ? (
						<button
							type="button"
							disabled={isWithdrawing}
							onClick={() => void withdrawConfirmation()}
							className="mx-3 mt-4 text-left text-[14.5px] text-muted-foreground underline decoration-white/25 underline-offset-4 transition-colors duration-150 animate-in fade-in hover:text-foreground disabled:opacity-50"
						>
							Withdraw age confirmation
						</button>
					) : null}
				</SidebarColumn>
				<main
					className={cn(
						"w-full max-w-[1060px] px-4 pt-[22px] pb-28 sm:px-8",
						entrance.page
					)}
				>
					<ViewSwitch view={page.slug || "overview"} data={search} order={ORDER}>
						{shown => (
							<ModerationPageContent
								key={shown.view}
								guildId={server.id}
								view={shown.view}
								search={shown.data}
							/>
						)}
					</ViewSwitch>
				</main>
			</div>
		</AgeConfirmationContext.Provider>
	);
}

/**
 * One moderation page, under its header. Each route has already checked its own search, so the
 * search it's given is that page's.
 */
function ModerationPageContent({
	guildId,
	view,
	search
}: {
	readonly guildId: string;
	readonly view: string;
	readonly search: Record<string, unknown>;
}) {
	const page = PAGES.find(entry => (entry.slug || "overview") === view) ?? PAGES[0]!;
	const navigate = useNavigate();
	// The Queue and Cases show their own, since they list what's opened.
	const opensInPlace = view === "overview" || view === "live" || view === "audit";

	return (
		<>
			{opensInPlace ? (
				<OpenRecordDialogs
					guildId={guildId}
					search={search as OpenRecordSearch}
					onMember={memberId =>
						void navigate({
							to: "/moderation/$guildId/$view",
							params: { guildId, view: "cases" },
							search: { member: memberId }
						})
					}
					onClose={() =>
						void navigate({
							to: ".",
							search: (previous: Record<string, unknown>) => ({
								...previous,
								...NOTHING_OPEN
							}),
							replace: true,
							resetScroll: false
						})
					}
				/>
			) : null}
			<PageHeader icon={page.icon} title={page.title} description={page.description} />
			{view === "queue" || view === "cases" ? (
				<CasesPage guildId={guildId} view={view} search={search as CaseSearch} />
			) : view === "live" ? (
				<LivePage guildId={guildId} search={search as LiveSearch} />
			) : view === "members" ? (
				<MembersPage guildId={guildId} search={search as MemberSearch} />
			) : view === "statistics" ? (
				<StatisticsPage
					guildId={guildId}
					days={(search as { days?: DashboardStatisticsDays }).days ?? 30}
				/>
			) : view === "evidence" ? (
				<EvidencePage guildId={guildId} search={search as EvidenceSearch} />
			) : view === "audit" ? (
				<AuditLogPage guildId={guildId} search={search as AuditSearch} />
			) : (
				<OverviewPage guildId={guildId} />
			)}
		</>
	);
}
