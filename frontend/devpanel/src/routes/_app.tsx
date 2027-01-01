import {
	Link,
	Outlet,
	createFileRoute,
	redirect,
	useRouterState,
	useNavigate
} from "@tanstack/react-router";
import {
	Database,
	FileClock,
	KeyRound,
	LayoutGrid,
	LogOut,
	Server,
	ShieldCheck,
	Trash2
} from "lucide-react";
import type { ReactNode } from "react";

import { Button } from "@/components/ui/Button";
import { cn } from "@/lib/Utils";
import { forgetSigned, loadSigned } from "@/lib/Signed";
import { signOut } from "@/server/Auth";

export const Route = createFileRoute("/_app")({
	beforeLoad: async () => {
		const signed = await loadSigned();
		if (!signed) throw redirect({ to: "/login" });

		return { signed };
	},
	component: Layout
});

/** The panel's sections, in the order the bar shows them. */
const SECTIONS = [
	{ to: "/", label: "Overview", icon: LayoutGrid },
	{ to: "/sql", label: "SQL", icon: Database },
	{ to: "/servers", label: "Servers", icon: Server },
	{ to: "/keys", label: "Keys", icon: KeyRound },
	{ to: "/erasure", label: "Erasure", icon: Trash2 },
	{ to: "/audit", label: "Audit log", icon: FileClock }
] as const;

/**
 * The signed-in layout: the bar, the sections, and the page.
 *
 * @returns The layout.
 */
function Layout(): ReactNode {
	const { signed } = Route.useRouteContext();
	const navigate = useNavigate();

	return (
		<div className="min-h-dvh pb-[env(safe-area-inset-bottom)]">
			<header className="sticky top-0 z-20 bg-topbar/85 shadow-[inset_0_-1px_0_var(--border)] backdrop-blur-[18px] backdrop-saturate-150">
				<div className="mx-auto flex max-w-[1320px] items-center gap-3 px-4 py-2.5 sm:px-6">
					<Link
						to="/"
						className="flex items-center gap-2.5 text-[20px] font-bold tracking-tight"
					>
						<img src="/branding/drawn.svg" alt="" width={32} height={32} />
						<span>
							Repaint <span className="text-subtle">dev</span>
						</span>
					</Link>
					<nav
						aria-label="Sections"
						className="ml-4 hidden items-center gap-1 lg:flex"
					>
						{SECTIONS.map(section => (
							<SectionLink key={section.to} {...section} />
						))}
					</nav>
					<span
						className={cn(
							"ml-auto hidden items-center gap-1.5 rounded-full px-3 py-1 text-[13.5px] font-semibold transition-colors duration-300 sm:flex",
							signed.canWrite
								? "bg-warning/15 text-warning"
								: "bg-secondary text-muted-foreground"
						)}
					>
						<ShieldCheck className="size-4" />
						{signed.canWrite ? "Changes unlocked" : "Read only"}
					</span>
					<span className="ml-auto flex items-center gap-2 sm:ml-0">
						{signed.user.avatarUrl ? (
							<img
								src={signed.user.avatarUrl}
								alt=""
								className="size-8 rounded-full"
							/>
						) : null}
						<span className="hidden text-[15px] font-semibold md:inline">
							{signed.user.username}
						</span>
					</span>
					<Button
						variant="ghost"
						size="icon"
						aria-label="Sign out"
						onClick={async () => {
							await signOut({ data: { csrfToken: signed.csrfToken } });
							forgetSigned();
							await navigate({ to: "/login" });
						}}
					>
						<LogOut className="size-5" />
					</Button>
				</div>
				<nav
					aria-label="Sections"
					className="flex gap-1 overflow-x-auto px-3 pb-2 [scrollbar-width:none] lg:hidden"
				>
					{SECTIONS.map(section => (
						<SectionLink key={section.to} {...section} />
					))}
				</nav>
			</header>
			<main className="mx-auto max-w-[1320px] px-4 py-6 [view-transition-name:page] sm:px-6 sm:py-8">
				<Outlet />
			</main>
		</div>
	);
}

/**
 * One section in the bar.
 *
 * @param props The section.
 * @returns The link.
 */
function SectionLink({ to, label, icon: Icon }: (typeof SECTIONS)[number]): ReactNode {
	// The page being opened, even while it loads, so a click lights its tab straight away.
	const pathname = useRouterState({ select: state => state.location.pathname });
	const isCurrent = to === "/" ? pathname === "/" : pathname.startsWith(to);

	return (
		<Link
			to={to}
			aria-current={isCurrent ? "page" : undefined}
			className={cn(
				"flex h-10 shrink-0 items-center gap-2 rounded-lg px-3.5 text-[15.5px] font-semibold transition-colors duration-150",
				isCurrent
					? "dabbed text-white"
					: "text-muted-foreground hover:bg-card hover:text-foreground"
			)}
		>
			<Icon className="size-[18px]" />
			{label}
		</Link>
	);
}
