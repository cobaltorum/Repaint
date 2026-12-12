import { HeadContent, Link, Outlet, Scripts, createRootRoute } from "@tanstack/react-router";
import type { ReactNode } from "react";

import { Button } from "@/components/ui/Button";
import { Toaster } from "@/components/ui/Sonner";
import { TooltipProvider } from "@/components/ui/Tooltip";
import styles from "@/styles/globals.css?url";

export const Route = createRootRoute({
	head: () => ({
		meta: [
			{ charSet: "utf-8" },
			{ name: "viewport", content: "width=device-width, initial-scale=1" },
			{ name: "theme-color", content: "#15191e" },
			{ title: "Repaint" }
		],
		links: [
			{ rel: "icon", href: "/branding/repaint.png" },
			{ rel: "stylesheet", href: styles }
		]
	}),
	component: () => (
		<Document>
			<Outlet />
		</Document>
	),
	errorComponent: ({ error, reset }) => (
		<Document>
			<Notice
				title="That didn't load"
				body={
					error instanceof Error
						? error.message
						: "Repaint couldn't finish this request."
				}
			>
				<Button onClick={reset}>Try again</Button>
			</Notice>
		</Document>
	),
	notFoundComponent: () => (
		<Notice title="There's no page here" body="It may have moved, or the link is wrong.">
			<Button asChild variant="secondary">
				<Link to="/">Go to your servers</Link>
			</Button>
		</Notice>
	)
});

/**
 * The HTML document every page renders in.
 */
function Document({ children }: { readonly children: ReactNode }) {
	return (
		<html lang="en">
			<head>
				<HeadContent />
			</head>
			<body>
				<TooltipProvider delayDuration={225}>{children}</TooltipProvider>
				<Toaster position="bottom-center" />
				<Scripts />
			</body>
		</html>
	);
}

/**
 * A full-page message, for errors and missing pages.
 */
function Notice({
	title,
	body,
	children
}: {
	readonly title: string;
	readonly body: string;
	readonly children: ReactNode;
}) {
	return (
		<main className="grid min-h-dvh place-items-center p-6">
			<div className="grid max-w-md justify-items-center gap-3 text-center">
				<img src="/branding/repaint.png" alt="" className="size-16" />
				<h1 className="text-3xl font-bold tracking-tight">{title}</h1>
				<p className="text-lg text-muted-foreground" role="alert">
					{body}
				</p>
				<div className="mt-2">{children}</div>
			</div>
		</main>
	);
}
