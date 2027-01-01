import { createFileRoute, notFound } from "@tanstack/react-router";

import { findPage } from "@/lib/Pages";

/**
 * A settings page. The server's layout draws it, so switching from Home or another page animates;
 * this route only turns away pages that don't exist.
 */
export const Route = createFileRoute("/_app/$guildId/$page")({
	beforeLoad: ({ params }) => {
		if (!findPage(params.page)) throw notFound();
	},
	component: () => null
});
