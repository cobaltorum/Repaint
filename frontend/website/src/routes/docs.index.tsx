import { Link, createFileRoute } from "@tanstack/react-router";
import { Chat, Punished, Says } from "@/components/docs/Examples";
import { SearchButton } from "@/components/docs/SearchBox";
import { SECTIONS } from "@/docs/Navigation";
import { originOf } from "@/lib/Head";
import { pageHead } from "@/lib/Site";

export const Route = createFileRoute("/docs/")({
	head: ({ matches }) =>
		pageHead({
			title: "Repaint Docs",
			description:
				"What every Repaint feature does, how it works, and what each setting and command means.",
			path: "/docs",
			origin: originOf(matches)
		}),
	component: DocsHome
});

/** Where most people start in the guides. */
const FIRST_GUIDES = [
	["Add Repaint to your server", "guides/add-repaint"],
	["Recommended setup", "guides/first-setup"]
] as const;

/**
 * The docs' front page: the search, where to start, and every page.
 */
function DocsHome() {
	return (
		<main className="min-w-0 pt-10 pb-20 lg:pt-12">
			<div className="max-w-[760px]">
				<h1 className="text-[42px] leading-[1.04] font-extrabold tracking-[-0.04em] text-balance sm:text-[58px]">
					Repaint Docs
				</h1>
				<p className="mt-4 text-[20px] leading-[1.55] text-pretty text-muted-foreground">
					What every feature does, how it works, and what each setting and command
					means.
				</p>
				<SearchButton isLarge className="mt-8" />
			</div>

			<section className="mt-14 grid items-center gap-x-12 gap-y-8 xl:grid-cols-[minmax(0,1fr)_minmax(0,460px)]">
				<div>
					<h2 className="text-[28px] font-bold tracking-[-0.025em]">
						New to Repaint?
					</h2>
					<p className="mt-3 max-w-[520px] text-[17.5px] leading-[1.65] text-muted-foreground">
						The guides take you through setting things up, one step at a time.
						Adding Repaint takes about three minutes, and the recommended setup
						about twenty more.
					</p>
					<div className="mt-6 flex flex-wrap gap-x-8 gap-y-3 text-[17px] font-semibold">
						{FIRST_GUIDES.map(([title, slug]) => (
							<Link
								key={slug}
								to="/docs/$"
								params={{ _splat: slug }}
								className="text-lilac underline-offset-4 hover:underline"
							>
								{title}
							</Link>
						))}
					</div>
				</div>
				<div className="[&_figure]:my-0">
					<Chat channel="mod-chat">
						<Says who="mira">!warn @toast Posting spoilers in general</Says>
						<Punished
							action="Warned"
							who="toast"
							id="1"
							reason="Posting spoilers in general"
						/>
					</Chat>
				</div>
			</section>

			<section className="mt-16">
				<h2 className="text-[28px] font-bold tracking-[-0.025em]">Every page</h2>
				<div className="mt-7 gap-x-12 sm:columns-2 xl:columns-3">
					{SECTIONS.map(section => (
						<div key={section.title} className="mb-9 break-inside-avoid">
							<h3 className="text-[18px] font-bold">{section.title}</h3>
							<ul className="mt-2">
								{section.pages.map(page => (
									<li key={page.slug}>
										<Link
											to="/docs/$"
											params={{ _splat: page.slug }}
											className="block py-1.5 text-[16.5px] text-muted-foreground underline-offset-4 transition-colors hover:text-foreground hover:underline"
										>
											{page.title}
										</Link>
									</li>
								))}
							</ul>
						</div>
					))}
				</div>
			</section>
		</main>
	);
}
