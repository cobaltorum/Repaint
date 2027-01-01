import { HeadContent, Link, Outlet, Scripts, createRootRoute } from "@tanstack/react-router";
import type { ReactNode } from "react";

import { Notice } from "@/components/Notice";
import { Button } from "@/components/ui/Button";
import { Toaster } from "@/components/ui/Sonner";
import { TooltipProvider } from "@/components/ui/Tooltip";
import styles from "@/styles/globals.css?url";

export const Route = createRootRoute({
	head: () => ({
		meta: [
			{ charSet: "utf-8" },
			{
				name: "viewport",
				content: "width=device-width, initial-scale=1, viewport-fit=cover"
			},
			{ name: "theme-color", content: "#141620" },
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
