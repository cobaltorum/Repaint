import { Link, createFileRoute } from "@tanstack/react-router";
import { ArrowRight } from "lucide-react";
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
				"Learn how to set up Repaint, moderate your server, and build your own commands.",
			path: "/docs",
			origin: originOf(matches)
		}),
	component: DocsHome
});

/** The guides for a task rather than a feature. */
const GOALS = SECTIONS.find(section => section.title === "Common tasks")!;

/**
 * The docs' front page: the search, where to begin, what people come to do, and every guide.
 */
function DocsHome() {
	return (
		<main className="min-w-0 pt-10 pb-20 lg:pt-12">
			<div className="max-w-[760px]">
				<h1 className="text-[42px] leading-[1.04] font-extrabold tracking-[-0.04em] text-balance sm:text-[58px]">
					Repaint Docs
				</h1>
				<p className="mt-4 text-[20px] leading-[1.55] text-pretty text-muted-foreground">
					Everything Repaint can do for your server, explained by the people who made
					it. No coat of jargon.
				</p>
				<SearchButton isLarge className="mt-8" />
			</div>

			<section className="mt-14 grid items-center gap-x-12 gap-y-8 xl:grid-cols-[minmax(0,1fr)_minmax(0,460px)]">
				<div>
					<h2 className="text-[28px] font-bold tracking-[-0.025em]">
						Watching paint dry? Start here
					</h2>
					<p className="mt-3 max-w-[520px] text-[17.5px] leading-[1.65] text-muted-foreground">
						Adding Repaint takes three minutes. The recommended setup takes about
						twenty more, and covers logs, punishments, spam, raids, and reports.
						After that, it mostly runs itself.
					</p>
					<div className="mt-6 flex flex-wrap gap-x-8 gap-y-3 text-[17px] font-semibold">
						<Link
							to="/docs/$"
							params={{ _splat: "start/add-repaint" }}
							className="text-lilac underline-offset-4 hover:underline"
						>
							Add Repaint to your server
						</Link>
						<Link
							to="/docs/$"
							params={{ _splat: "start/first-setup" }}
							className="text-lilac underline-offset-4 hover:underline"
						>
							Recommended setup
						</Link>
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
				<h2 className="text-[28px] font-bold tracking-[-0.025em]">{GOALS.title}</h2>
				<ul className="mt-5 divide-y border-y">
					{GOALS.pages.map(page => (
						<li key={page.slug}>
							<Link
								to="/docs/$"
								params={{ _splat: page.slug }}
								className="group grid items-center gap-x-8 gap-y-1 py-5 md:grid-cols-[minmax(0,330px)_1fr_24px]"
							>
								<span className="text-[20px] leading-[1.3] font-semibold transition-colors group-hover:text-mist">
									{page.title}
								</span>
								<span className="text-[16.5px] leading-[1.55] text-muted-foreground">
									{page.description}
								</span>
								<ArrowRight
									aria-hidden="true"
									className="size-5 text-subtle transition-transform duration-200 ease-out-quint group-hover:translate-x-1 max-md:hidden"
								/>
							</Link>
						</li>
					))}
				</ul>
			</section>

			<section className="mt-16">
				<h2 className="text-[28px] font-bold tracking-[-0.025em]">All guides</h2>
				<div className="mt-7 gap-x-12 sm:columns-2 xl:columns-3">
					{SECTIONS.filter(section => section !== GOALS).map(section => (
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
