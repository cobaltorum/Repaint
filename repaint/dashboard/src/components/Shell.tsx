import {
	useCallback,
	useEffect,
	useRef,
	useState,
	useLayoutEffect,
	type ReactNode,
	type ComponentType
} from "react";
import { Link, useLocation, useParams, useRouter, useNavigate } from "@tanstack/react-router";
import { useServerFn } from "@tanstack/react-start";
import {
	House,
	RefreshCw,
	Check,
	ChevronDown,
	ChevronUp,
	LogOut,
	Menu,
	Minus,
	Plus,
	Search
} from "lucide-react";
import { toast } from "sonner";
import { flushSync } from "react-dom";
import { PAGE_GROUPS, PAGE_SECTIONS, findPage, type SettingsPage } from "@/lib/Pages";
import { SETTINGS_INDEX } from "@/lib/SettingsIndex";
import { cn } from "@/lib/Utils";
import { refreshSnapshot } from "@/server/Settings";
import { PageHeader } from "@/components/settings/Layout";
import { AutomodPage } from "@/pages/AutomodPage";
import { CommandsPage } from "@/pages/CommandsPage";
import { GeneralPage } from "@/pages/GeneralPage";
import { ErrorLogPage } from "@/pages/ErrorLogPage";
import { HighlightsPage } from "@/pages/HighlightsPage";
import { LoggingPage } from "@/pages/LoggingPage";
import { ModerationPage } from "@/pages/ModerationPage";
import { PlanPage } from "@/pages/PlanPage";
import { ResponsesPage } from "@/pages/ResponsesPage";
import { ServerHomePage } from "@/pages/ServerHomePage";
import { ServerIcon } from "@/components/ServerPicker";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/Avatar";
import { Sheet, SheetContent, SheetTitle, SheetTrigger } from "@/components/ui/Sheet";
import {
	CommandDialog,
	CommandEmpty,
	CommandGroup,
	CommandInput,
	CommandItem,
	CommandList
} from "@/components/ui/Command";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuLabel,
	DropdownMenuSeparator,
	DropdownMenuTrigger
} from "@/components/ui/DropdownMenu";
import type { Server, SignedIn } from "@/lib/Types";
import { logout } from "@/server/Auth";

/** How long a refresh button stays disabled after a click, so it can't be used to spam the bot. */
export const REFRESH_COOLDOWN_MS = 15_000;

/** The slow spin a refresh button's icon shows while its data loads. */
export const SLOW_SPIN = "animate-[spin_1.4s_linear_infinite]";

/**
 * Disables something for a while after it's used.
 *
 * @returns Whether it's cooling down, and a function that starts the cooldown.
 */
export function useCooldown(duration = REFRESH_COOLDOWN_MS): readonly [boolean, () => void] {
	const [isCooling, setCooling] = useState(false);
	const timer = useRef<ReturnType<typeof setTimeout>>(undefined);

	useEffect(() => () => clearTimeout(timer.current), []);

	const start = useCallback(() => {
		clearTimeout(timer.current);
		setCooling(true);
		timer.current = setTimeout(() => setCooling(false), duration);
	}, [duration]);

	return [isCooling, start];
}

/**
 * The two dashboards a signed-in user moves between.
 */
type Dashboard = "settings" | "moderation";

/**
 * The dashboard shown last in this tab. It's only written in an effect, so the server, which never
 * runs effects, always reads null and the first render matches on both sides.
 */
let lastDashboard: Dashboard | null = null;

/**
 * Whether the server selector was reached from a dashboard, so it rolls back the other way. It
 * forgets the dashboard once shown, so opening a server from it doesn't slide that server in too.
 *
 * @returns Whether a dashboard was shown last in this tab.
 */
export function useReturnFromDashboard(): boolean {
	const [isReturning] = useState(() => lastDashboard !== null);

	useEffect(() => {
		lastDashboard = null;
	}, []);

	return isReturning;
}

/**
 * Notes which dashboard is showing. Moving between the two slides the whole screen, which the
 * router starts, so the page shouldn't also rise in by itself.
 *
 * @param dashboard The dashboard being shown.
 * @returns Whether it was reached from the other one.
 */
export function useDashboardCrossing(dashboard: Dashboard): boolean {
	const [from] = useState(() => lastDashboard);

	useEffect(() => {
		lastDashboard = dashboard;
	}, [dashboard]);

	return from !== null && from !== dashboard;
}

declare module "@tanstack/react-router" {
	interface HistoryState {
		/** Whether the sidebar opened the page, so it moves up or down like the sidebar's list. */
		fromSidebar?: boolean;
	}
}

/** A sidebar row's mark on the ruler, in paint for the open page. */
export const RULER_TICK =
	"relative lg:after:absolute lg:after:top-1/2 lg:after:-left-7 lg:after:h-[1.5px] lg:after:w-3.5 lg:after:bg-line [&.dabbed]:after:h-[3px] [&.dabbed]:after:-translate-y-px [&.dabbed]:after:bg-paint-shadow";

/**
 * Runs the paint on a sidebar's ruler down to the open page's row, and keeps it there while the
 * sidebar folds or scrolls.
 *
 * @param pathname The open page.
 * @returns The ref of the element the ruler is in.
 */
function useRulerPaint(pathname: string) {
	const column = useRef<HTMLElement>(null);

	useEffect(() => {
		const element = column.current;
		const scroller = element?.querySelector<HTMLElement>(":scope > :last-child");
		const list = scroller?.firstElementChild;
		if (!element || !scroller || !list) return;

		// The open page's row, or its module's while that's folded.
		const findRow = () =>
			[...list.querySelectorAll<HTMLElement>(".dabbed, [aria-current=page]")]
				.filter(row => !row.closest("[inert]"))
				.at(-1);
		const paint = () => {
			const row = findRow();
			if (!row) return element.style.removeProperty("--reach");

			const { top, height } = row.getBoundingClientRect();
			const reach = top + height / 2 - element.getBoundingClientRect().top;
			element.style.setProperty(
				"--reach",
				`${Math.min(element.clientHeight, Math.max(0, reach))}px`
			);
		};
		const observer = new ResizeObserver(paint);
		// A page opened some other way, such as by search, may be out of view here. It waits for its
		// module to unfold.
		const timer = setTimeout(() => findRow()?.scrollIntoView({ block: "nearest" }), 250);

		observer.observe(list);
		scroller.addEventListener("scroll", paint, { passive: true });
		return () => {
			clearTimeout(timer);
			observer.disconnect();
			scroller.removeEventListener("scroll", paint);
		};
	}, [pathname]);

	return column;
}

/**
 * The sidebar's column: full height under the top bar, from the window's left edge, its contents
 * lined up with the top bar's. A ruler runs down its edge, with paint down to the open page. On phones
 * and tablets it folds into a bar at the foot of the screen, in reach of a thumb, that names the open page and
 * slides the same sidebar up.
 */
export function SidebarColumn({
	title,
	children
}: {
	/** The open page, shown on the phone bar. */
	readonly title: string;
	readonly children: ReactNode;
}) {
	const [isOpen, setOpen] = useState(false);
	const location = useLocation();
	const column = useRulerPaint(location.pathname);

	// Picking a page in the drawer closes it.
	useEffect(() => setOpen(false), [location.pathname]);

	return (
		<>
			<div className="border-r bg-sidebar max-lg:hidden">
				<aside
					ref={column}
					className="sticky top-[62px] -mt-px ml-auto h-[calc(100dvh-62px)] w-[344px]"
				>
					<div className="ruler" aria-hidden="true">
						<div className="ruler-paint">
							<svg viewBox="0 0 44 34">
								<path d="M0 0H44V9C44 15 38 15 38 9.5C38 6 33 6 33 10V26C33 33 24 33 24 26V11C24 7 19 7 19 11V16C19 21 12 21 12 16V9C12 5 7 5 7 9C7 14 0 14 0 9Z" />
							</svg>
						</div>
						<div className="ruler-ticks" />
					</div>
					<div className="h-full overflow-y-auto pr-3 pl-16 [scrollbar-color:var(--secondary)_transparent] [scrollbar-width:thin]">
						<div className="grid content-start gap-[3px] py-7">{children}</div>
					</div>
				</aside>
			</div>
			<div
				data-slot="phone-bar"
				className="fixed inset-x-0 bottom-0 z-20 h-(--phone-bar) bg-topbar/90 px-4 pt-2 shadow-[inset_0_1px_0_var(--border)] backdrop-blur-[18px] backdrop-saturate-150 lg:hidden"
			>
				<Sheet open={isOpen} onOpenChange={setOpen}>
					<SheetTrigger className="mx-auto flex h-11 w-full max-w-xl items-center gap-3 rounded-lg bg-card px-3.5 text-left text-[16.5px] font-semibold transition-colors active:bg-secondary">
						<Menu className="size-5 shrink-0 text-subtle" aria-hidden="true" />
						<span className="min-w-0 flex-1 truncate">{title}</span>
						<span className="sr-only">, open the menu</span>
						<ChevronUp
							className="size-5 shrink-0 text-subtle"
							aria-hidden="true"
						/>
					</SheetTrigger>
					<SheetContent
						side="bottom"
						className="mx-auto max-h-[85dvh] max-w-xl gap-0 overflow-y-auto overscroll-contain rounded-t-xl border-none bg-sidebar pb-[env(safe-area-inset-bottom)] ease-out-quint data-[state=closed]:duration-200 data-[state=open]:duration-300"
					>
						<SheetTitle className="sr-only">Menu</SheetTitle>
						<div className="grid content-start gap-[3px] px-4 pt-4 pb-6">
							{children}
						</div>
					</SheetContent>
				</Sheet>
			</div>
		</>
	);
}

/**
 * The settings pages, in groups. A module with pages inside it folds open when it's opened, or with
 * its plus, and folds away whichever was open before.
 */
export function SettingsNavigation({
	guildId,
	isLocked
}: {
	readonly guildId: string;
	/** Whether only the Commands page opens, since v1's permissions aren't synced yet. */
	readonly isLocked: boolean;
}) {
	const { page: current = "", _splat = "" } = useParams({ strict: false });
	const [opened, setOpened] = useState(current);
	const [subpage] = _splat.split("/");

	useEffect(() => setOpened(current), [current]);

	return (
		<nav aria-label="Settings" className="grid gap-[3px]">
			{PAGE_GROUPS.map(group => (
				<div key={group.label ?? "first"} className="grid gap-[3px]">
					{group.label ? (
						<span className="mx-3 mt-[22px] mb-1.5 text-[15px] font-bold text-subtle">
							{group.label}
						</span>
					) : null}
					{group.pages.map(page => (
						<NavigationItem
							key={page.slug}
							guildId={guildId}
							page={page}
							isLocked={isLocked}
							isCurrent={page.slug === current}
							subpage={page.slug === current ? subpage : undefined}
							isOpen={page.slug === opened}
							onToggle={() =>
								setOpened(open => (open === page.slug ? "" : page.slug))
							}
						/>
					))}
				</div>
			))}
		</nav>
	);
}

/**
 * A settings page in the sidebar, and the pages inside it on a line under it.
 */
function NavigationItem({
	guildId,
	page,
	isLocked,
	isCurrent,
	subpage,
	isOpen,
	onToggle
}: {
	readonly guildId: string;
	readonly page: SettingsPage;
	readonly isLocked: boolean;
	/** Whether the page or one inside it is open. */
	readonly isCurrent: boolean;
	/** The open page inside this one, if any. */
	readonly subpage: string | undefined;
	/** Whether the pages inside it show. */
	readonly isOpen: boolean;
	readonly onToggle: () => void;
}) {
	const sections = isLocked ? [] : (PAGE_SECTIONS[page.slug] ?? []);
	const Sign = isOpen ? Minus : Plus;

	return (
		<div>
			<div className="relative">
				<Link
					to="/$guildId/$page"
					params={{ guildId, page: page.slug }}
					state={{ fromSidebar: true }}
					resetScroll={false}
					disabled={isLocked && page.slug !== "commands"}
					activeOptions={{ exact: true, includeSearch: false }}
					className={cn(
						"flex h-[46px] items-center gap-3 rounded-lg px-3 text-[16.5px] font-medium text-sidebar-foreground transition-colors duration-150 hover:text-foreground aria-disabled:pointer-events-none aria-disabled:opacity-40",
						RULER_TICK,
						isCurrent ? "font-semibold !text-white" : "hover:bg-white/[0.04]",
						// While the open page is folded away, its module stands in for it.
						isCurrent && !(subpage && isOpen) && "dabbed"
					)}
				>
					<page.icon className="size-[21px] text-white" aria-hidden="true" />
					{page.title}
					{isLocked && page.slug === "commands" ? (
						<span className="ml-auto grid size-[22px] place-items-center rounded-full bg-red-600 text-[13px] font-bold text-white">
							<span aria-hidden="true">1</span>
							<span className="sr-only">needs your attention</span>
						</span>
					) : null}
				</Link>
				{sections.length ? (
					<button
						type="button"
						aria-expanded={isOpen}
						aria-label={`${isOpen ? "Fold" : "Unfold"} ${page.title}`}
						onClick={onToggle}
						className="absolute inset-y-0 right-1 z-10 my-auto grid size-9 place-items-center rounded-md text-subtle transition-colors duration-150 hover:bg-white/[0.07] hover:text-foreground"
					>
						<Sign aria-hidden="true" className="size-[17px]" />
					</button>
				) : null}
			</div>
			{sections.length ? (
				<div
					inert={!isOpen}
					className={cn(
						"grid transition-[grid-template-rows,opacity] duration-200 ease-out-quint",
						isOpen ? "grid-rows-[1fr] opacity-100" : "grid-rows-[0fr] opacity-0"
					)}
				>
					<div className="overflow-hidden">
						<div className="mt-1 mb-2 ml-[22px] grid gap-0.5 border-l-[1.5px] border-line/50 pl-3">
							{sections.map(section => (
								<Link
									key={section.path}
									to="/$guildId/$page/$"
									params={{
										guildId,
										page: page.slug,
										_splat: section.path
									}}
									state={{ fromSidebar: true }}
									resetScroll={false}
									className={cn(
										"relative flex min-h-10 items-center rounded-lg px-3 py-2 text-[15.5px] leading-snug font-medium text-muted-foreground transition-colors duration-150 after:absolute after:top-1/2 after:-left-3 after:h-[1.5px] after:w-2 after:bg-line/60 hover:text-foreground",
										section.path === subpage
											? "dabbed font-semibold !text-white"
											: "hover:bg-white/[0.04]"
									)}
								>
									{section.title}
								</Link>
							))}
						</div>
					</div>
				</div>
			) : null}
		</div>
	);
}

/**
 * A pill whose label slides open and shut. The label's grid track animates from 0fr to 1fr, so no
 * width is hard-coded.
 */
function pillClass(isOpen: boolean, isCurrent = false): string {
	return cn(
		"inline-flex h-[38px] items-center rounded-lg border border-transparent bg-white/[0.04] px-[10.5px] text-[14.5px] font-semibold text-muted-foreground transition-[gap,padding,background-color,color,opacity] duration-300 ease-out-quint hover:bg-white/[0.07] hover:text-foreground disabled:pointer-events-none disabled:opacity-50",
		isOpen && "gap-2 pr-4 pl-[13px]",
		isCurrent && "border-line bg-white/[0.07] text-foreground"
	);
}

function PillLabel({
	isOpen,
	children
}: {
	readonly isOpen: boolean;
	readonly children: ReactNode;
}) {
	return (
		<span
			className={cn(
				"grid transition-[grid-template-columns,opacity] duration-300 ease-out-quint",
				isOpen ? "grid-cols-[1fr] opacity-100" : "grid-cols-[0fr] opacity-0"
			)}
		>
			<span className="overflow-hidden whitespace-nowrap">{children}</span>
		</span>
	);
}

/**
 * Home and Refresh data, centred above the navigation. Only one shows its label: Home on the
 * server's home page, Refresh data on its settings pages.
 */
export function SidebarPills({
	server,
	isLocked
}: {
	readonly server: { readonly id: string; readonly csrfToken: string };
	/** Whether Home is closed too, since v1's permissions aren't synced yet. */
	readonly isLocked: boolean;
}) {
	const isHome = !useParams({ strict: false }).page;
	const router = useRouter();
	const refresh = useServerFn(refreshSnapshot);
	const [isRefreshing, setRefreshing] = useState(false);
	// Spins on to the end of its turn after the data arrives, so it never stops part-way round.
	const [isSpinning, setSpinning] = useState(false);
	const [isCooling, startCooldown] = useCooldown();

	return (
		<div className="mb-4 flex justify-center gap-1.5">
			<Link
				to="/$guildId"
				params={{ guildId: server.id }}
				resetScroll={false}
				disabled={isLocked}
				aria-label="Home"
				aria-current={isHome ? "page" : undefined}
				className={cn(
					pillClass(isHome, isHome),
					"aria-disabled:pointer-events-none aria-disabled:opacity-40"
				)}
			>
				<House className="size-[17px]" />
				<PillLabel isOpen={isHome}>Home</PillLabel>
			</Link>
			<button
				type="button"
				aria-label="Refresh channels & roles"
				disabled={isRefreshing || isCooling}
				aria-busy={isRefreshing}
				className={pillClass(!isHome)}
				onClick={async () => {
					setRefreshing(true);
					setSpinning(true);
					startCooldown();

					try {
						await refresh({
							data: { guildId: server.id, csrfToken: server.csrfToken }
						});
						await router.invalidate();
					} catch (error) {
						toast.error("Couldn't refresh", {
							description: error instanceof Error ? error.message : undefined
						});
					} finally {
						setRefreshing(false);
					}
				}}
			>
				{/* An even-sized box on its own layer turns about its true centre without jitter. */}
				<span
					aria-hidden="true"
					className={cn(
						"grid size-[18px] shrink-0 place-items-center will-change-transform",
						isSpinning && SLOW_SPIN
					)}
					onAnimationIteration={() => {
						if (!isRefreshing) setSpinning(false);
					}}
				>
					<RefreshCw className="size-[17px]" />
				</span>
				{/* The label stays the same, so the pill doesn't resize and shift the icon. */}
				<PillLabel isOpen={!isHome}>Reload data</PillLabel>
			</button>
		</div>
	);
}

/**
 * What a switch shows: the view's address, and what it was given with it.
 */
interface Shown<Data> {
	readonly view: string;
	readonly data: Data;
}

/**
 * Scrolls to the setting the address names, such as `#setting=Reviewers~0` for the first setting
 * titled Reviewers, and flashes it so it's easy to spot.
 *
 * @param behavior How to scroll there.
 * @returns Whether the address named a setting that's showing.
 */
function revealSetting(behavior: ScrollBehavior): boolean {
	const match = /^#setting=(.+)~(\d+)$/.exec(window.location.hash);
	if (!match) return false;

	const title = decodeURIComponent(match[1]!);
	const target = [...document.querySelectorAll<HTMLElement>("[data-setting]")].filter(
		element => element.dataset.setting === title
	)[Number(match[2])];
	if (!target) return false;

	target.scrollIntoView({ block: "center", behavior });

	if (!matchMedia("(prefers-reduced-motion: reduce)").matches)
		target.animate(
			[
				{ boxShadow: "0 0 0 2px rgb(88 101 242 / 0.9)" },
				{ boxShadow: "0 0 0 2px rgb(88 101 242 / 0)" }
			],
			{ duration: 1600, delay: 150, easing: "ease-out" }
		);

	return true;
}

/**
 * Where an address is in the sidebar's order. One the sidebar doesn't list, such as one of AI Auto
 * Moderation's subpages, is where the page it's inside is.
 */
function placeOf(address: string, order: readonly string[]): number {
	const place = order.indexOf(address);
	const parent = address.replace(/\/?[^/]*$/, "");

	return place >= 0 || !parent ? place : placeOf(parent, order);
}

/**
 * Switches pages as the old dashboard did: the page fades out over 115 ms, moving the way you're
 * heading, and the next one rises or drops in over 215 ms. The old page stays
 * where you scrolled it, with what it was given, while it leaves; the jump to the top happens in the
 * one frame where nothing is showing, so it's never seen. The links that switch pages don't reset
 * scroll themselves.
 */
export function ViewSwitch<Data>({
	view,
	data,
	order,
	isStill = false,
	isSameView = (left, right) => left === right,
	children
}: {
	/** The address to show, such as "commands/custom": it or its first part is in `order`. */
	readonly view: string;
	/** What the view is shown with, kept with the old view while it leaves. */
	readonly data: Data;
	/** The addresses in the sidebar's order, so a switch knows which way it's going. */
	readonly order: readonly string[];
	/** Whether the first view shows without rising in. */
	readonly isStill?: boolean;
	/** Whether two addresses are one view, which swaps in place without moving. */
	readonly isSameView?: (left: string, right: string) => boolean;
	readonly children: (shown: Shown<Data>) => ReactNode;
}) {
	const [shown, setShown] = useState<Shown<Data>>({ view, data });
	const rendered = useRef(view);
	const ref = useRef<HTMLDivElement>(null);
	const router = useRouter();
	const visit = useRef(router.state.location.state);

	useLayoutEffect(() => {
		const element = ref.current;
		const previous = rendered.current;

		if (!element) return;

		const last = visit.current;
		const next = router.state.location.state;
		// Going back undoes the last move, so it goes by how that page was opened.
		const isFromSidebar = (next.__TSR_index < last.__TSR_index ? last : next).fromSidebar;
		visit.current = next;

		if (isSameView(previous, view)) {
			rendered.current = view;
			setShown(current =>
				current.view === view && current.data === data ? current : { view, data }
			);

			return;
		}

		const still = matchMedia("(prefers-reduced-motion: reduce)").matches;
		// Between pages, and to anything picked in the sidebar, it moves up and down like the sidebar's
		// list. Into and out of a page's subpages, by its rows or the trail above it, it moves sideways.
		const isSideways = !isFromSidebar && view.split("/")[0] === previous.split("/")[0];
		const axis = isSideways ? "X" : "Y";
		const climb = isSideways ? 0 : placeOf(view, order) - placeOf(previous, order);
		const direction =
			(climb || view.split("/").length - previous.split("/").length) < 0 ? -1 : 1;
		let cancelled = false;
		let animation: Animation | undefined;

		const run = async () => {
			if (!still) {
				animation = element.animate(
					[
						{ opacity: 1, transform: `translate${axis}(0)` },
						{ opacity: 0, transform: `translate${axis}(${-direction * 16}px)` }
					],
					{ duration: 115, easing: "cubic-bezier(.4, 0, 1, 1)", fill: "forwards" }
				);
				await animation.finished.catch(() => undefined);
			}

			if (cancelled) return;

			rendered.current = view;
			flushSync(() => setShown({ view, data }));
			if (!revealSetting("instant")) window.scrollTo({ top: 0, behavior: "instant" });
			animation?.cancel();

			if (!still)
				animation = element.animate(
					[
						{ opacity: 0, transform: `translate${axis}(${direction * 22}px)` },
						{ opacity: 1, transform: `translate${axis}(0)` }
					],
					{ duration: 215, easing: "cubic-bezier(.16, 1, .3, 1)" }
				);
		};

		void run();

		return () => {
			cancelled = true;
			animation?.cancel();
		};
	}, [view, data]);

	return (
		<div
			ref={ref}
			className={
				isStill
					? undefined
					: "animate-in duration-[215ms] ease-[cubic-bezier(.16,1,.3,1)] fade-in slide-in-from-bottom-3"
			}
		>
			{children(shown)}
		</div>
	);
}

/**
 * Home's place among the pages: the server's address with no page after it.
 */
const HOME = "home";

/**
 * Each page's own component, given the parts of the address after it for its subpages. A page not
 * built yet shows its heading and says so.
 */
const PAGES: Readonly<Record<string, ComponentType<{ readonly path: readonly string[] }>>> = {
	general: GeneralPage,
	plan: PlanPage,
	commands: CommandsPage,
	responses: ResponsesPage,
	errors: ErrorLogPage,
	automod: AutomodPage,
	highlights: HighlightsPage,
	moderation: ModerationPage,
	logging: LoggingPage
};

/**
 * The pages and those inside them in the sidebar's order, Home first above them, so a switch knows
 * which way it's going.
 */
const ORDER = [
	HOME,
	...PAGE_GROUPS.flatMap(group => group.pages).flatMap(({ slug }) => [
		slug,
		...(PAGE_SECTIONS[slug] ?? []).map(section => `${slug}/${section.path}`)
	])
];

/**
 * Shows the open settings page, switching between pages with the shared page motion.
 */
export function PageView({ isStill }: { readonly isStill: boolean }) {
	const params = useParams({ strict: false });
	// The page and any subpage, such as "commands/custom": each address is its own view.
	const slug = [params.page ?? HOME, params._splat].filter(Boolean).join("/");

	return (
		<ViewSwitch
			view={slug}
			data={null}
			order={ORDER}
			isStill={isStill}
			// A renamed command is the same view under a new address, so it swaps in place.
			isSameView={(left, right) => viewOf(left) === viewOf(right)}
		>
			{shown => <SettingsPageContent key={viewOf(shown.view)} slug={shown.view} />}
		</ViewSwitch>
	);
}

/**
 * The view an address shows: a named subpage, such as one custom command, is one view whatever its
 * name, so renaming it doesn't remount it.
 */
function viewOf(address: string): string {
	return address.split("/").length > 2 ? address.replace(/[^/]+$/, "*") : address;
}

/**
 * One page's content: Home, a page's own component, or its heading and a note while it's being
 * rebuilt.
 */
function SettingsPageContent({ slug: address }: { readonly slug: string }) {
	if (address === HOME) return <ServerHomePage />;

	const [slug = "", ...path] = address.split("/");
	const page = findPage(slug);
	const Page = PAGES[slug];

	if (!page) return null;
	if (Page) return <Page path={path} />;

	return (
		<>
			<PageHeader icon={page.icon} title={page.title} description={page.description} />
			<p className="rounded-lg bg-card px-5 py-4 text-muted-foreground">
				This page is being rebuilt for Repaint.
			</p>
		</>
	);
}

/**
 * The top bar: Repaint, the open server in a squircle, search, and the signed-in user.
 */
export function TopBar({
	signedIn,
	servers,
	current,
	isModeration,
	isLocked
}: {
	readonly signedIn: SignedIn;
	readonly servers: readonly Server[];
	/** The open server, or null on the home page. */
	readonly current: Server | null;
	/** Whether the moderation dashboard is open, rather than the settings. */
	readonly isModeration: boolean;
	/** Whether only the Commands page opens, so there's nothing to search. */
	readonly isLocked: boolean;
}) {
	return (
		<header
			data-slot="top-bar"
			className="sticky top-0 z-20 bg-topbar/80 shadow-[inset_0_-1px_0_var(--border)] backdrop-blur-[18px] backdrop-saturate-150"
		>
			<div className="mx-auto flex max-w-[1320px] items-center gap-2 px-4 py-2.5 sm:gap-3 sm:px-6">
				<Link
					to="/"
					aria-label="Repaint home"
					className="relative mr-1.5 flex shrink-0 items-center gap-2.5 text-[22px] after:absolute after:-inset-1.5 font-bold tracking-tight"
				>
					<img src="/branding/drawn.svg" alt="" className="size-[34px]" />
					<span className="max-sm:hidden">Repaint</span>
				</Link>
				<ServerSwitcher
					servers={servers}
					current={current}
					isModeration={isModeration}
				/>
				{/* Search finds settings, which the moderation dashboard doesn't have. */}
				{isModeration || isLocked ? (
					<div className="mx-auto" />
				) : (
					<SearchCommand current={current} servers={servers} />
				)}
				<UserMenu signedIn={signedIn} />
			</div>
		</header>
	);
}

/**
 * The open server in a squircle, which opens a list of the user's other servers.
 */
function ServerSwitcher({
	servers,
	current,
	isModeration
}: {
	readonly servers: readonly Server[];
	readonly current: Server | null;
	readonly isModeration: boolean;
}) {
	const navigate = useNavigate();

	return (
		<DropdownMenu>
			<DropdownMenuTrigger className="group flex min-w-0 items-center gap-2.5 rounded-lg bg-card py-[5px] pr-3 pl-[5px] text-[15.5px] font-semibold sm:pr-3.5 transition-colors hover:bg-secondary data-[state=open]:bg-secondary">
				{current ? (
					<ServerIcon name={current.name} iconUrl={current.iconUrl} />
				) : (
					<span className="size-8 rounded-lg bg-secondary" aria-hidden="true" />
				)}
				<span className="max-w-[220px] min-w-0 truncate">
					{current?.name ?? "Choose a server"}
				</span>
				<ChevronDown className="size-4 text-subtle transition-transform duration-200 group-data-[state=open]:rotate-180" />
			</DropdownMenuTrigger>
			<DropdownMenuContent
				align="start"
				sideOffset={8}
				className="max-h-[60vh] w-72 overflow-y-auto"
			>
				<DropdownMenuLabel>Your servers</DropdownMenuLabel>
				{servers
					.filter(server => server.installed && !server.isDeveloperOnly)
					.map(server => (
						<DropdownMenuItem
							key={server.id}
							className="gap-2.5 py-2 text-[15.5px]"
							onSelect={() =>
								void navigate({
									// Moderation access alone opens only the moderation dashboard.
									to:
										isModeration || !server.canEditSettings
											? "/moderation/$guildId"
											: "/$guildId",
									params: { guildId: server.id }
								})
							}
						>
							<ServerIcon
								name={server.name}
								iconUrl={server.iconUrl}
								className="size-7"
							/>
							<span className="truncate">{server.name}</span>
							{server.id === current?.id ? (
								<Check className="ml-auto size-4" />
							) : null}
						</DropdownMenuItem>
					))}
				<DropdownMenuSeparator />
				<DropdownMenuItem
					className="py-2 text-[15.5px]"
					onSelect={() => void navigate({ to: isModeration ? "/moderation" : "/" })}
				>
					All servers
				</DropdownMenuItem>
			</DropdownMenuContent>
		</DropdownMenu>
	);
}

/**
 * Search: inside a server, its pages; on the home page, the servers. Ctrl K or ⌘K opens it.
 */
function SearchCommand({
	current,
	servers
}: {
	readonly current: Server | null;
	readonly servers: readonly Server[];
}) {
	const [isOpen, setOpen] = useState(false);
	const [query, setQuery] = useState("");
	// The search starts empty each time it opens.
	const close = () => {
		setOpen(false);
		setQuery("");
	};
	const navigate = useNavigate();

	useEffect(() => {
		const onKey = (event: KeyboardEvent) => {
			if (event.key.toLowerCase() === "k" && (event.ctrlKey || event.metaKey)) {
				event.preventDefault();
				setOpen(open => !open);
			}
		};

		window.addEventListener("keydown", onKey);

		return () => window.removeEventListener("keydown", onKey);
	}, []);

	return (
		<>
			<button
				type="button"
				onClick={() => setOpen(true)}
				className="mx-auto flex h-[42px] w-full max-w-[480px] items-center gap-2.5 rounded-lg bg-card px-3.5 text-[15.5px] text-subtle transition-colors hover:bg-secondary max-lg:hidden"
			>
				<Search className="size-[18px]" />
				{current ? "Search settings" : "Search servers"}
				<kbd className="ml-auto rounded-md border border-line px-1.5 py-0.5 text-[11.5px] font-semibold">
					Ctrl K
				</kbd>
			</button>
			<button
				type="button"
				aria-label={current ? "Search settings" : "Search servers"}
				onClick={() => setOpen(true)}
				className="ml-auto grid size-11 shrink-0 place-items-center rounded-lg text-muted-foreground transition-colors active:bg-card lg:hidden"
			>
				<Search className="size-5" />
			</button>
			<CommandDialog open={isOpen} onOpenChange={next => (next ? setOpen(true) : close())}>
				<CommandInput
					placeholder={current ? "Search settings" : "Search servers"}
					value={query}
					onValueChange={setQuery}
				/>
				<CommandList>
					<CommandEmpty>Nothing matches.</CommandEmpty>
					{current
						? PAGE_GROUPS.map(group => (
								<CommandGroup
									key={group.label ?? "first"}
									heading={group.label ?? "Settings"}
								>
									{group.pages.map(page => (
										<CommandItem
											key={page.slug}
											value={`${page.title} ${page.description}`}
											onSelect={() => {
												close();
												void navigate({
													to: "/$guildId/$page",
													params: {
														guildId: current.id,
														page: page.slug
													},
													// The page's own switch scrolls up once the old page is gone.
													resetScroll: false
												});
											}}
										>
											<page.icon />
											{page.title}
										</CommandItem>
									))}
									{group.pages.flatMap(page =>
										(PAGE_SECTIONS[page.slug] ?? []).map(section => (
											<CommandItem
												key={`${page.slug}/${section.path}`}
												value={`${section.title} ${page.title}`}
												onSelect={() => {
													close();
													void navigate({
														to: "/$guildId/$page/$",
														params: {
															guildId: current.id,
															page: page.slug,
															_splat: section.path
														},
														resetScroll: false
													});
												}}
											>
												<page.icon />
												{section.title}
												<span className="ml-auto text-[13px] text-muted-foreground">
													{page.title}
												</span>
											</CommandItem>
										))
									)}
								</CommandGroup>
							))
						: null}
					{/* Settings only show once something is typed, so the list starts with the pages. */}
					{current && query.trim() ? (
						<CommandGroup heading="Individual settings">
							{SETTINGS_INDEX.map(setting => {
								const page = findPage(setting.page)!;
								const address = `/${current.id}/${setting.page}${setting.path ? `/${setting.path}` : ""}`;

								return (
									<CommandItem
										key={`${address}/${setting.title}/${setting.occurrence}`}
										value={`${setting.title} ${setting.where} ${address} ${setting.occurrence}`}
										keywords={[setting.description]}
										onSelect={() => {
											const isHere =
												window.location.pathname === address;

											close();
											void navigate({
												to: setting.path
													? "/$guildId/$page/$"
													: "/$guildId/$page",
												params: {
													guildId: current.id,
													page: setting.page,
													_splat: setting.path
												},
												hash: `setting=${encodeURIComponent(setting.title)}~${setting.occurrence}`,
												resetScroll: false
											}).then(() => {
												// A new page scrolls to it as it comes in; this one is already showing.
												if (isHere)
													requestAnimationFrame(() =>
														revealSetting("smooth")
													);
											});
										}}
									>
										<page.icon />
										<span className="min-w-0 truncate">
											{setting.title}
										</span>
										<span className="ml-auto shrink-0 text-[13px] text-muted-foreground">
											{setting.where}
										</span>
									</CommandItem>
								);
							})}
						</CommandGroup>
					) : (
						<CommandGroup heading="Servers">
							{servers
								.filter(server => server.installed)
								.map(server => (
									<CommandItem
										key={server.id}
										value={server.name}
										onSelect={() => {
											close();
											void navigate(
												server.canEditSettings
													? {
															to: "/$guildId/$page",
															params: {
																guildId: server.id,
																page: "general"
															}
														}
													: {
															to: "/moderation/$guildId",
															params: {
																guildId: server.id
															}
														}
											);
										}}
									>
										<ServerIcon
											name={server.name}
											iconUrl={server.iconUrl}
											className="size-6"
										/>
										{server.name}
									</CommandItem>
								))}
						</CommandGroup>
					)}
				</CommandList>
			</CommandDialog>
		</>
	);
}

/**
 * The signed-in user, which opens a menu to sign out.
 */
function UserMenu({ signedIn }: { readonly signedIn: SignedIn }) {
	const signOut = useServerFn(logout);
	const navigate = useNavigate();
	const { user } = signedIn;

	return (
		<DropdownMenu>
			<DropdownMenuTrigger
				aria-label={user.displayName}
				className="group flex shrink-0 items-center gap-2.5 rounded-lg py-[5px] pr-[5px] pl-[5px] text-[15.5px] font-semibold transition-colors hover:bg-card data-[state=open]:bg-card sm:pr-2.5"
			>
				<Avatar className="size-8">
					{user.avatarUrl ? <AvatarImage src={user.avatarUrl} alt="" /> : null}
					<AvatarFallback>{user.displayName.slice(0, 1)}</AvatarFallback>
				</Avatar>
				<span className="max-sm:hidden">{user.displayName}</span>
				<ChevronDown className="size-4 max-sm:hidden text-subtle transition-transform duration-200 group-data-[state=open]:rotate-180" />
			</DropdownMenuTrigger>
			<DropdownMenuContent align="end" sideOffset={8} className="w-48">
				<DropdownMenuItem
					className="py-2 text-[15.5px]"
					onSelect={async () => {
						try {
							await signOut({ data: { csrfToken: signedIn.csrfToken } });
							await navigate({ to: "/login" });
						} catch {
							toast.error("Couldn't log out. Try again.");
						}
					}}
				>
					<LogOut />
					Log out
				</DropdownMenuItem>
			</DropdownMenuContent>
		</DropdownMenu>
	);
}
