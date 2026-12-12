import { Link, Outlet, createFileRoute, redirect, useNavigate } from "@tanstack/react-router";
import { Database, FileClock, LayoutGrid, LogOut, Server, ShieldCheck, Trash2 } from "lucide-react";
import type { ReactNode } from "react";

import { Button } from "@/components/ui/Button";
import { cn } from "@/lib/Utils";
import { getSigned, signOut } from "@/server/Auth";

export const Route = createFileRoute("/_app")({
	beforeLoad: async () => {
		const signed = await getSigned();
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
			<header className="sticky top-0 z-20 bg-topbar/85 backdrop-blur-[18px] backdrop-saturate-150">
				<div className="mx-auto flex max-w-[1320px] items-center gap-3 px-4 py-2.5 sm:px-6">
					<Link
						to="/"
						className="flex items-center gap-2.5 text-[20px] font-bold tracking-tight"
					>
						<img src="/branding/repaint.png" alt="" width={32} height={32} />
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
							"ml-auto hidden items-center gap-1.5 rounded-full px-3 py-1 text-[13.5px] font-semibold sm:flex",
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
			<main className="mx-auto max-w-[1320px] px-4 py-6 sm:px-6 sm:py-8">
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
	return (
		<Link
			to={to}
			activeOptions={{ exact: to === "/" }}
			className="flex h-10 shrink-0 items-center gap-2 rounded-xl px-3.5 text-[15.5px] font-semibold text-muted-foreground transition-colors duration-150 hover:bg-card hover:text-foreground"
			activeProps={{ className: "bg-sidebar-accent !text-white" }}
		>
			<Icon className="size-[18px]" />
			{label}
		</Link>
	);
}
