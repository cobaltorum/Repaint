import { createFileRoute, getRouteApi } from "@tanstack/react-router";

import { Closing } from "@/components/home/Closing";
import { Faq } from "@/components/home/Faq";
import { Hero } from "@/components/home/Hero";
import { More } from "@/components/home/More";
import { Plans } from "@/components/home/Plans";
import { Showcase } from "@/components/home/Showcase";
import { originOf } from "@/lib/Head";
import { pageHead } from "@/lib/Site";

const rootRoute = getRouteApi("__root__");

export const Route = createFileRoute("/")({
	head: ({ matches }) =>
		pageHead({
			title: "Repaint",
			description:
				"A Discord moderation bot that reads what people mean, not just what they type. Disguised scams, pile-ons and banned members on new accounts, caught and handled.",
			path: "/",
			origin: originOf(matches)
		}),
	component: HomePage
});

/**
 * The home page.
 */
function HomePage() {
	const links = rootRoute.useLoaderData();

	return (
		<main>
			<Hero links={links} />
			<Showcase />
			<More />
			<Plans />
			<Faq />
			<Closing links={links} />
		</main>
	);
}
