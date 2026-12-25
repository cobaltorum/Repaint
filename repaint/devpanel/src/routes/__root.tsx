import { HeadContent, Outlet, Scripts, createRootRoute } from "@tanstack/react-router";
import type { ReactNode } from "react";

import { SignInFrame, Notice } from "@/components/Panel";
import { Button } from "@/components/ui/Button";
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
			{ name: "robots", content: "noindex, nofollow" },
			{ title: "Repaint dev panel" }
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
			<SignInFrame title="That didn't load">
				<Notice>
					{error instanceof Error ? error.message : "The request failed."}
				</Notice>
				<Button onClick={reset}>Try again</Button>
			</SignInFrame>
		</Document>
	),
	notFoundComponent: () => (
		<SignInFrame title="There's no page here">
			<Button asChild variant="secondary">
				<a href="/">Go to the overview</a>
			</Button>
		</SignInFrame>
	)
});

/**
 * The HTML document every page renders in.
 *
 * @param props The page.
 * @returns The document.
 */
function Document({ children }: { readonly children: ReactNode }): ReactNode {
	return (
		<html lang="en">
			<head>
				<HeadContent />
			</head>
			<body>
				{children}
				<Scripts />
			</body>
		</html>
	);
}
