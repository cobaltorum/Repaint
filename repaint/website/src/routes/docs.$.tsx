import { use, type ReactNode } from "react";
import { Link, createFileRoute, notFound, redirect } from "@tanstack/react-router";
import { Article } from "@/components/docs/Layout";
import { PROSE } from "@/components/docs/Prose";
import { CommandPage } from "@/components/docs/Reference";
import { slugify, type Heading } from "@/docs/Headings";
import { MOVED, PAGES, sectionOf } from "@/docs/Navigation";
import { hasGuide, headingsOf, loadGuide } from "@/docs/Pages";
import { COMMAND_GROUPS, commandOf, commandTitle } from "@/docs/Reference";
import { originOf } from "@/lib/Head";
import { pageHead } from "@/lib/Site";
import { MissingPage } from "./docs";

export const Route = createFileRoute("/docs/$")({
	loader: async ({ params }) => {
		const slug = params._splat ?? "";
		const moved = MOVED[slug];
		if (moved) throw redirect({ to: "/docs/$", params: { _splat: moved }, statusCode: 301 });
		if (commandOf(slug)) return;
		if (!PAGES.some(page => page.slug === slug) || !hasGuide(slug)) throw notFound();

		await loadGuide(slug);
	},
	head: ({ matches, params }) => {
		const slug = params._splat ?? "";
		const command = commandOf(slug);
		const page = PAGES.find(entry => entry.slug === slug);
		const title = command ? commandTitle(command) : (page?.title ?? "No page here");

		return pageHead({
			title: `${title} | Repaint Docs`,
			description:
				(command
					? `${command.description} Usage, arguments, examples and who can run it.`
					: page?.description) ??
				"Docs and guides for Repaint, the moderation bot for Discord.",
			path: `/docs/${slug}`,
			origin: originOf(matches)
		});
	},
	component: Guide,
	notFoundComponent: MissingPage
});

/**
 * One page, or one command's reference page.
 */
function Guide() {
	const slug = Route.useParams()._splat ?? "";
	const command = commandOf(slug);

	if (command)
		return (
			<Article
				key={slug}
				slug={slug}
				title={commandTitle(command)}
				description={command.description}
				trail={
					<Link
						to="/docs/$"
						params={{ _splat: "commands" }}
						className="transition-colors hover:text-foreground"
					>
						All commands
					</Link>
				}
				headings={[]}
			>
				<CommandPage command={command} />
			</Article>
		);

	const page = PAGES.find(entry => entry.slug === slug)!;

	return (
		<Article
			key={slug}
			slug={slug}
			title={page.title}
			description={page.description}
			trail={sectionOf(slug)?.title}
			headings={slug === "commands" ? COMMAND_HEADINGS : headingsOf(slug)}
		>
			<GuideText slug={slug} />
		</Article>
	);
}

/** The command list's headings, which its groups make rather than its text. */
const COMMAND_HEADINGS: readonly Heading[] = COMMAND_GROUPS.map(group => ({
	id: slugify(group.title),
	title: group.title,
	depth: 2
}));

/**
 * A guide's text, with the site's components in place of Markdown's.
 */
function GuideText({ slug }: { readonly slug: string }): ReactNode {
	const Text = use(loadGuide(slug));

	return <Text components={PROSE} />;
}
