import { HeadContent, Outlet, Scripts, createRootRoute } from "@tanstack/react-router";
import { ReactElement } from "react";

import { Notice } from "../components/Notice";
import styles from "../styles.css?url";

export const Route = createRootRoute({
	head: () => ({
		meta: [
			{ charSet: "utf-8" },
			{ name: "viewport", content: "width=device-width, initial-scale=1" },
			{ name: "robots", content: "noindex, nofollow, noarchive" },
			{ name: "theme-color", content: "#15191e" },
			{ title: "Repaint Transcripts" }
		],
		links: [
			{ rel: "stylesheet", href: styles },
			{ rel: "icon", href: "/branding/repaint.png", type: "image/png" }
		]
	}),
	component: Document,
	errorComponent: () => (
		<Notice
			title="This transcript didn't display"
			body="Its saved data couldn't be shown. Reload the page to try again."
			role="alert"
		/>
	),
	notFoundComponent: () => (
		<Notice
			title="Open a transcript link"
			body="Use the complete link from a message log, including the part after the #."
		/>
	)
});

/**
 * Emits only a generic shell on the server; private content is decrypted in the browser.
 *
 * @returns The HTML document containing the current route, head metadata, and hydration scripts.
 */
function Document(): ReactElement {
	return (
		<html lang="en">
			<head>
				<HeadContent />
			</head>
			<body>
				<header className="viewer-header" aria-label="Repaint">
					<div className="viewer-brand">
						<img src="/branding/repaint.png" width="34" height="34" alt="" />
						<span className="brand-name">Repaint</span>
					</div>
				</header>
				<Outlet />
				<Scripts />
			</body>
		</html>
	);
}
