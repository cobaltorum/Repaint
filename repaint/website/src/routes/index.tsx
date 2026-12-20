import { createFileRoute, getRouteApi } from "@tanstack/react-router";
import { Closing } from "@/components/home/Closing";
import { Faq } from "@/components/home/Faq";
import { Hero } from "@/components/home/Hero";
import { Plans } from "@/components/home/Plans";
import { Showcase } from "@/components/home/Showcase";
import { useScenes } from "@/hooks/Scenes";
import { originOf } from "@/lib/Head";
import { pageHead } from "@/lib/Site";

const rootRoute = getRouteApi("__root__");

export const Route = createFileRoute("/")({
	head: ({ matches }) =>
		pageHead({
			title: "Repaint",
			description:
				"A free Discord moderation bot that reads disguised words, recognizes banned members on new accounts, and runs commands you build.",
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
	useScenes();

	return (
		<main>
			<Hero links={links} />
			<Showcase />
			<Plans />
			<Closing links={links} />
			<Faq />
		</main>
	);
}
