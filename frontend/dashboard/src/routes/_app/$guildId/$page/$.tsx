import { createFileRoute, notFound } from "@tanstack/react-router";

import { isSubpage } from "@/lib/Pages";

/**
 * A page's subpage, such as Commands › Custom commands. The server's layout draws it, as it does
 * pages; this route only turns away addresses the page doesn't have.
 */
export const Route = createFileRoute("/_app/$guildId/$page/$")({
	beforeLoad: ({ params }) => {
		// The page's own address matches here too, with nothing after it.
		if (params._splat && !isSubpage(params.page, params._splat.split("/"))) throw notFound();
	},
	component: () => null
});
