import {
	HeadContent,
	Link,
	Outlet,
	Scripts,
	createRootRoute,
	useLocation
} from "@tanstack/react-router";

import { Menu, X } from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";
import { Button } from "@/components/ui/Button";
import { useRiseOnScroll } from "@/hooks/InView";
import { PRIVACY_EMAIL, getSiteLinks, type SiteLinks } from "@/lib/Site";
import styles from "@/styles/globals.css?url";

export const Route = createRootRoute({
	loader: () => getSiteLinks(),
	head: () => ({
		meta: [
			{ charSet: "utf-8" },
			{ name: "viewport", content: "width=device-width, initial-scale=1" },
			{ name: "theme-color", content: "#5865f2" }
		],
		links: [
			{ rel: "icon", href: "/branding/repaint.png" },
			{ rel: "stylesheet", href: styles }
		]
	}),
	component: Root,
	notFoundComponent: () => (
		<main className="mx-auto flex min-h-[60vh] max-w-[480px] flex-col items-center justify-center px-6 py-24 text-center">
			<img src="/branding/repaint.png" alt="" className="size-16" />
			<h1 className="mt-6 text-[30px] font-bold tracking-[-0.025em]">
				There's no page here
			</h1>
			<p className="mt-3 text-[18px] text-muted-foreground">
				It may have moved, or the link is wrong.
			</p>
			<Button asChild variant="secondary" className="mt-8">
				<Link to="/">Go to the home page</Link>
			</Button>
		</main>
	)
});

/**
 * Every page: the top bar, the page, and the footer.
 */
function Root() {
	const links = Route.useLoaderData();
	useRiseOnScroll();

	return (
		<html lang="en">
			<head>
				<HeadContent />
				{/* Marks that scripts run, so content waiting to animate in is only hidden then. */}
				<script>{"document.documentElement.dataset.js=''"}</script>
				{/* Without scripts, paint rolls never play, so show what they paint. */}
			</head>
			<body>
				<a
					href="#main"
					className="sr-only focus:not-sr-only focus:fixed focus:top-3 focus:left-3 focus:z-50 focus:rounded-[10px] focus:bg-primary focus:px-4 focus:py-2"
				>
					Skip to content
				</a>
				<TopBar links={links} />
				<div id="main">
					<Outlet />
				</div>
				<Footer links={links} />
				<Scripts />
			</body>
		</html>
	);
}

/**
 * The bar along the top, built like the dashboard's: the bucket and name, the page links as pills,
 * and the way in.
 */
function TopBar({ links }: { readonly links: SiteLinks }) {
	const pill =
		"header-item rounded-xl px-3.5 py-2 text-[15.5px] font-semibold text-muted-foreground transition-colors duration-150 hover:bg-card hover:text-foreground";
	/** When each piece of the bar drops in, left to right, on the first render. */
	const at = (ms: number) => ({ animationDelay: `${ms}ms` });
	const [isMenuOpen, setMenuOpen] = useState(false);
	const location = useLocation();

	// Any navigation, including a tap on one of the menu's own links, closes it.
	useEffect(() => setMenuOpen(false), [location.href]);

	useEffect(() => {
		if (!isMenuOpen) return;

		const close = (event: KeyboardEvent) => {
			if (event.key === "Escape") setMenuOpen(false);
		};

		window.addEventListener("keydown", close);
		return () => window.removeEventListener("keydown", close);
	}, [isMenuOpen]);

	return (
		<header className="header-bar sticky top-0 z-40 bg-topbar/80 backdrop-blur-[18px] backdrop-saturate-150">
			<div className="mx-auto flex max-w-[1320px] items-center gap-2 px-4 py-2.5 sm:gap-3 sm:px-6">
				<Link
					to="/"
					aria-label="Repaint home"
					className="header-item mr-3 flex items-center gap-2.5 text-[22px] font-bold tracking-tight"
					style={at(80)}
				>
					<img src="/branding/repaint.png" alt="" width={34} height={34} />
					<span className="max-[359px]:hidden">Repaint</span>
				</Link>
				<nav className="hidden items-center gap-1 md:flex">
					<Link to="/" hash="features" className={pill} style={at(150)}>
						Features
					</Link>
					<Link to="/" hash="plans" className={pill} style={at(200)}>
						Plans
					</Link>
					<Link
						to="/docs"
						activeProps={{ className: "text-foreground" }}
						className={pill}
						style={at(250)}
					>
						Docs
					</Link>
					<Link to="/privacy" className={pill} style={at(300)}>
						Privacy
					</Link>
					<Link to="/terms" className={pill} style={at(350)}>
						Terms
					</Link>
				</nav>
				<div className="ml-auto flex items-center gap-2">
					{/* The wrappers move, so the buttons keep their own press. */}
					<span className="header-item hidden sm:block" style={at(400)}>
						<Button asChild variant="secondary">
							<a href={links.dashboard}>Open dashboard</a>
						</Button>
					</span>
					{links.invite && (
						<span className="header-item block" style={at(460)}>
							<Button asChild>
								<a href={links.invite}>Add to Discord</a>
							</Button>
						</span>
					)}
					<span className="header-item block md:hidden" style={at(500)}>
						<Button
							variant="ghost"
							size="icon"
							className="size-11 [&_svg:not([class*='size-'])]:size-6"
							aria-label={isMenuOpen ? "Close menu" : "Open menu"}
							aria-expanded={isMenuOpen}
							aria-controls="site-menu"
							onClick={() => setMenuOpen(open => !open)}
						>
							{isMenuOpen ? <X /> : <Menu />}
						</Button>
					</span>
				</div>
			</div>
			<div
				id="site-menu"
				data-open={isMenuOpen}
				inert={!isMenuOpen}
				className="site-menu grid md:hidden"
			>
				<nav aria-label="Pages" className="overflow-hidden">
					<div className="mx-auto flex max-w-[1320px] flex-col gap-1 px-4 pt-1 pb-4">
						{[
							{ to: "/", hash: "features", label: "Features" },
							{ to: "/", hash: "plans", label: "Plans" },
							{ to: "/docs", label: "Docs" },
							{ to: "/privacy", label: "Privacy" },
							{ to: "/terms", label: "Terms" }
						].map(item => (
							<Link
								key={item.label}
								to={item.to}
								hash={item.hash}
								onClick={() => setMenuOpen(false)}
								className="rounded-xl px-3.5 py-3 text-[17px] font-semibold text-muted-foreground transition-colors hover:bg-card hover:text-foreground"
							>
								{item.label}
							</Link>
						))}
						<Button
							asChild
							variant="secondary"
							size="lg"
							className="mt-2 sm:hidden"
						>
							<a href={links.dashboard}>Open dashboard</a>
						</Button>
					</div>
				</nav>
			</div>
		</header>
	);
}

/**
 * The footer: where things are, the legal pages, and the contact.
 */
function Footer({ links }: { readonly links: SiteLinks }) {
	return (
		<footer className="mt-12 bg-topbar">
			<div className="mx-auto grid max-w-[1320px] gap-10 px-6 py-14 sm:grid-cols-[1.4fr_1fr_1fr_1fr]">
				<div>
					<div className="flex items-center gap-2.5">
						<img src="/branding/repaint.png" alt="" width={28} height={28} />
						<span className="text-[19px] font-bold tracking-tight">Repaint</span>
					</div>
					<p className="mt-3 max-w-[300px] text-[14.5px] leading-[1.6] text-subtle">
						A moderation bot for Discord. Repaint isn't made by, affiliated with
						or endorsed by Discord.
					</p>
				</div>
				<FooterColumn title="Product">
					<Link to="/" hash="features">
						Features
					</Link>
					<Link to="/" hash="plans">
						Plans
					</Link>
					<a href={links.dashboard}>Dashboard</a>
					<Link to="/docs">Docs</Link>
				</FooterColumn>
				<FooterColumn title="Legal">
					<Link to="/privacy">Privacy policy</Link>
					<Link to="/terms">Terms of service</Link>
				</FooterColumn>
				<FooterColumn title="Contact">
					<a href={`mailto:${PRIVACY_EMAIL}`}>{PRIVACY_EMAIL}</a>
				</FooterColumn>
			</div>
			<div className="mx-auto max-w-[1320px] px-6 pb-10 text-[14px] text-subtle">
				© {new Date().getFullYear()} Repaint
			</div>
		</footer>
	);
}

/**
 * One column of footer links, headed like the dashboard's setting groups.
 */
function FooterColumn({
	title,
	children
}: {
	readonly title: string;
	readonly children: ReactNode;
}) {
	return (
		<div>
			<h2 className="text-[13.5px] font-bold tracking-[0.06em] text-subtle uppercase">
				{title}
			</h2>
			<div className="mt-3 flex flex-col gap-2.5 text-[15.5px] text-muted-foreground [&_a]:w-fit [&_a]:transition-colors [&_a:hover]:text-foreground">
				{children}
			</div>
		</div>
	);
}
