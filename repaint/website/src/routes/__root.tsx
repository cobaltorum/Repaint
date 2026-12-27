import {
	HeadContent,
	Link,
	Outlet,
	Scripts,
	createRootRoute,
	useLocation
} from "@tanstack/react-router";

import type { ReactNode } from "react";
import { Bar, Brand } from "@/components/Bar";
import { Button } from "@/components/ui/Button";
import { Mail } from "@/components/Mail";
import { getSiteLinks, isTranscriptPath, type SiteLinks } from "@/lib/Site";
import figtree from "@fontsource-variable/figtree/files/figtree-latin-wght-normal.woff2?url";
import styles from "@/styles/globals.css?url";

export const Route = createRootRoute({
	loader: () => getSiteLinks(),
	head: ({ matches }) => ({
		meta: [
			{ charSet: "utf-8" },
			{ name: "viewport", content: "width=device-width, initial-scale=1" },
			{ name: "theme-color", content: "#5865f2" }
		],
		links: [
			{ rel: "icon", href: "/branding/repaint.png" },
			// Without this, the browser only finds the font once the stylesheet has loaded.
			{
				rel: "preload",
				as: "font",
				type: "font/woff2",
				href: figtree,
				crossOrigin: "anonymous"
			},
			// A transcript has a stylesheet of its own, and the site's reset would change its messages.
			...(matches.some(match => isTranscriptPath(match.pathname))
				? []
				: [{ rel: "stylesheet", href: styles }])
		]
	}),
	component: Root,
	notFoundComponent: () => (
		<main className="mx-auto flex min-h-[60vh] max-w-[480px] flex-col items-center justify-center px-6 py-24 text-center">
			<h1 className="text-[30px] font-bold tracking-[-0.025em]">There's no page here</h1>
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
 * Every page: its logo, the page, the footer, and the bar along the bottom.
 */
function Root() {
	const links = Route.useLoaderData();
	const { pathname } = useLocation();
	// The home page draws its own logo, and adds to the bar. The docs put the logo with their guides.
	const isHome = pathname === "/";
	const isDocs = /^\/docs(\/|$)/.test(pathname);

	// A transcript fills the page, without the site's logo, footer and bar.
	if (isTranscriptPath(pathname))
		return (
			<html lang="en">
				<head>
					<HeadContent />
				</head>
				<body>
					<Outlet />
					<Scripts />
				</body>
			</html>
		);

	return (
		<html lang="en">
			<head>
				<HeadContent />
			</head>
			<body>
				<a
					href="#main"
					className="sr-only focus:not-sr-only focus:fixed focus:top-3 focus:left-3 focus:z-50 focus:rounded-lg focus:bg-primary focus:px-4 focus:py-2"
				>
					Skip to content
				</a>
				{!isHome && !isDocs && (
					<header className="mx-auto max-w-[1200px] px-6 pt-6">
						<Brand />
					</header>
				)}
				<div id="main">
					<Outlet />
				</div>
				{!isHome && <Footer links={links} />}
				{!isHome && (
					<Bar>
						<a href={links.dashboard} className="ml-auto">
							Open Dashboard
						</a>
						{links.invite && (
							<a href={links.invite}>
								<span className="dabbed px-4 py-1 font-semibold">
									Invite
								</span>
							</a>
						)}
					</Bar>
				)}
				<Scripts />
			</body>
		</html>
	);
}

/**
 * The footer: where things are, the legal pages, and the contact.
 */
function Footer({ links }: { readonly links: SiteLinks }) {
	return (
		<footer className="mt-12 mb-(--bar) border-t-[1.5px] border-line bg-topbar">
			<div className="mx-auto grid max-w-[1320px] gap-10 px-6 py-14 sm:grid-cols-[1.4fr_1fr_1fr_1fr]">
				<div>
					<div className="flex items-center gap-2.5">
						<img src="/branding/drawn.svg" alt="" width={28} height={28} />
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
					<Mail />
					<a href="https://github.com/cobaltorum/Repaint">GitHub</a>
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
			<h2 className="text-[15.5px] font-semibold">{title}</h2>
			<div className="mt-3 flex flex-col gap-2.5 text-[15.5px] text-muted-foreground [&_a]:w-fit [&_a]:transition-colors [&_a:hover]:text-foreground">
				{children}
			</div>
		</div>
	);
}
