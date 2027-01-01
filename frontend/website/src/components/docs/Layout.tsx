import { useEffect, useState, type ReactNode } from "react";
import { Link, useLocation } from "@tanstack/react-router";
import { ArrowLeft, ArrowRight, ChevronRight, Menu, Pencil, X } from "lucide-react";
import { Dialog } from "radix-ui";
import type { Heading } from "@/docs/Headings";
import { PAGES, SECTIONS, sectionOf, type DocsPage } from "@/docs/Navigation";
import { Brand } from "@/components/Bar";
import { cn } from "@/lib/Utils";
import { DocsSearch, SearchButton } from "./SearchBox";

/** Where the pages' sources are. */
const SOURCE = "https://github.com/cobaltorum/Repaint/blob/main/frontend/website/src/docs/pages";

/**
 * The docs around a page: the pages on the left, or behind a button on a phone, and the search.
 */
export function DocsLayout({ children }: { readonly children: ReactNode }) {
	const slug = useSlug();
	const [isMenuOpen, setMenuOpen] = useState(false);
	const section = sectionOf(slug);

	useEffect(() => setMenuOpen(false), [slug]);

	return (
		<DocsSearch>
			<div className="sticky top-0 z-30 flex items-center gap-2 border-b bg-background/95 px-4 py-2 backdrop-blur-[12px] sm:px-6 lg:hidden">
				<Brand className="mr-1 shrink-0" nameClassName="sr-only" />
				<Dialog.Root open={isMenuOpen} onOpenChange={setMenuOpen}>
					<Dialog.Trigger className="flex h-11 min-w-0 flex-1 cursor-pointer items-center gap-3 rounded-lg px-2 text-left font-semibold">
						<Menu aria-hidden="true" className="size-5 shrink-0 text-subtle" />
						<span className="truncate">{section?.title ?? "All docs"}</span>
					</Dialog.Trigger>
					<Dialog.Portal>
						<Dialog.Overlay className="docs-overlay fixed inset-0 z-50 bg-black/60" />
						<Dialog.Content
							aria-describedby={undefined}
							className="docs-drawer fixed inset-y-0 left-0 z-50 flex w-[min(340px,88vw)] flex-col bg-sidebar"
						>
							<div className="flex items-center justify-between py-3 pr-3 pl-6">
								<Dialog.Title className="text-[19px] font-bold">
									Pages
								</Dialog.Title>
								<Dialog.Close
									aria-label="Close"
									className="grid size-11 cursor-pointer place-items-center rounded-lg text-subtle hover:bg-secondary hover:text-foreground"
								>
									<X aria-hidden="true" className="size-5" />
								</Dialog.Close>
							</div>
							<div className="min-h-0 flex-1 overflow-y-auto px-3 pb-8">
								<PageList slug={slug} />
							</div>
						</Dialog.Content>
					</Dialog.Portal>
				</Dialog.Root>
				<SearchButton className="w-auto flex-1 max-sm:flex-none [&>span]:max-sm:sr-only" />
			</div>
			<div className="mx-auto max-w-[1320px] px-5 sm:px-6 lg:grid lg:grid-cols-[264px_minmax(0,1fr)] lg:gap-12">
				<aside className="hidden lg:block">
					<div className="sticky top-0 flex max-h-[calc(100vh-var(--bar))] flex-col pt-7">
						<Brand className="mb-5 shrink-0" />
						<SearchButton />
						<div className="-mx-3 mt-5 min-h-0 flex-1 overflow-y-auto px-3 pb-10 [scrollbar-color:var(--secondary)_transparent] [scrollbar-width:thin]">
							<PageList slug={slug} />
						</div>
					</div>
				</aside>
				{children}
			</div>
		</DocsSearch>
	);
}

/**
 * Gets the open page's address under `/docs/`.
 *
 * @returns The address, empty for the docs' front page.
 */
function useSlug(): string {
	return useLocation()
		.pathname.replace(/^\/docs\/?/, "")
		.replace(/\/$/, "");
}

/**
 * Every page by section. The open page's section is unfolded, and others open on a
 * press.
 */
function PageList({ slug }: { readonly slug: string }) {
	const current = sectionOf(slug)?.title ?? SECTIONS[0]!.title;
	const [open, setOpen] = useState<ReadonlySet<string>>(new Set([current]));

	// Arriving in a section, by a link or the search, unfolds it and leaves the others as they are.
	useEffect(() => setOpen(previous => new Set([...previous, current])), [current]);

	return (
		<nav aria-label="Pages" className="flex flex-col gap-1">
			{SECTIONS.map(section => {
				const isOpen = open.has(section.title);

				return (
					<div key={section.title}>
						<button
							type="button"
							aria-expanded={isOpen}
							onClick={() =>
								setOpen(previous => {
									const next = new Set(previous);
									if (!next.delete(section.title))
										next.add(section.title);
									return next;
								})
							}
							className="flex h-10 w-full cursor-pointer items-center justify-between rounded-lg px-3 text-left text-[16px] font-bold text-foreground transition-colors hover:bg-sidebar-accent"
						>
							{section.title}
							<ChevronRight
								aria-hidden="true"
								className={cn(
									"size-4 text-subtle transition-transform duration-200 ease-out-quint",
									isOpen && "rotate-90"
								)}
							/>
						</button>
						<div className="docs-fold" data-open={isOpen} inert={!isOpen}>
							<ul className="overflow-hidden">
								{section.pages.map(page => {
									const isCurrent =
										page.slug === slug ||
										(page.slug === "commands" &&
											slug.startsWith("commands/") &&
											!PAGES.some(entry => entry.slug === slug));

									return (
										<li key={page.slug}>
											<Link
												to="/docs/$"
												params={{ _splat: page.slug }}
												aria-current={
													isCurrent ? "page" : undefined
												}
												className={cn(
													"my-px block rounded-lg py-[7px] pr-2 pl-6 text-[15.5px] leading-[1.4] transition-colors",
													isCurrent
														? "dabbed font-semibold text-white"
														: "text-muted-foreground hover:bg-sidebar-accent hover:text-foreground"
												)}
											>
												{page.title}
											</Link>
										</li>
									);
								})}
							</ul>
						</div>
					</div>
				);
			})}
		</nav>
	);
}

/**
 * One page: its title, what it's about, its text, its contents, and the pages around it.
 */
export function Article({
	slug,
	title,
	description,
	trail,
	headings,
	children
}: {
	readonly slug: string;
	readonly title: string;
	readonly description: string;
	/** The section it's in, or the page it belongs to. */
	readonly trail: ReactNode;
	readonly headings: readonly Heading[];
	readonly children: ReactNode;
}) {
	const index = PAGES.findIndex(page => page.slug === slug);
	const previous = index > 0 ? PAGES[index - 1] : undefined;
	const next = index >= 0 ? PAGES[index + 1] : undefined;

	return (
		<main className="grid min-w-0 gap-12 pt-8 pb-20 lg:pt-12 xl:grid-cols-[minmax(0,1fr)_212px]">
			<div className="min-w-0 max-w-[760px]">
				<article>
					<p className="text-[15.5px] text-subtle">{trail}</p>
					<h1 className="mt-1.5 text-[36px] leading-[1.08] font-bold tracking-[-0.03em] text-balance sm:text-[46px]">
						{title}
					</h1>
					<p className="mt-4 text-[19.5px] leading-[1.55] text-pretty text-muted-foreground">
						{description}
					</p>
					{headings.length > 1 && (
						<details className="mt-6 rounded-lg bg-card xl:hidden">
							<summary className="cursor-pointer px-5 py-3.5 font-semibold">
								On this page
							</summary>
							<div className="px-3 pb-3">
								<Contents headings={headings} />
							</div>
						</details>
					)}
					<div className="docs-body mt-9">{children}</div>
				</article>
				{index >= 0 && (
					<footer className="mt-16">
						<a
							href={`${SOURCE}/${slug}.mdx`}
							rel="noreferrer"
							className="inline-flex items-center gap-2 text-[15.5px] text-subtle transition-colors hover:text-foreground"
						>
							<Pencil aria-hidden="true" className="size-4" />
							Something wrong or unclear? Fix this page on GitHub
						</a>
						<nav
							aria-label="Nearby pages"
							className="mt-6 flex flex-col justify-between gap-3 border-t pt-6 sm:flex-row"
						>
							{previous ? (
								<Neighbour page={previous} isNext={false} />
							) : (
								<span />
							)}
							{next && <Neighbour page={next} isNext />}
						</nav>
					</footer>
				)}
			</div>
			{headings.length > 1 && (
				<aside className="hidden xl:block">
					<div className="sticky top-12 max-h-[calc(100vh-48px-var(--bar))] overflow-y-auto [scrollbar-color:var(--secondary)_transparent] [scrollbar-width:thin]">
						<p className="px-3 pb-2 text-[15px] font-bold">On this page</p>
						<Contents headings={headings} />
					</div>
				</aside>
			)}
		</main>
	);
}

/**
 * A link to the page before or after this one.
 */
function Neighbour({ page, isNext }: { readonly page: DocsPage; readonly isNext: boolean }) {
	const Arrow = isNext ? ArrowRight : ArrowLeft;

	return (
		<Link
			to="/docs/$"
			params={{ _splat: page.slug }}
			className={cn(
				"group flex items-center gap-3 rounded-lg py-2 font-semibold text-muted-foreground transition-colors hover:text-foreground",
				isNext && "flex-row-reverse text-right"
			)}
		>
			<Arrow aria-hidden="true" className="size-5 shrink-0 text-subtle" />
			<span>
				<span className="sr-only">{isNext ? "Next: " : "Previous: "}</span>
				{page.title}
			</span>
		</Link>
	);
}

/**
 * The page's headings, marking the one being read.
 */
function Contents({ headings }: { readonly headings: readonly Heading[] }) {
	const [current, setCurrent] = useState<string | null>(null);

	useEffect(() => {
		const update = () => {
			const read = headings.filter(
				heading =>
					(document.getElementById(heading.id)?.getBoundingClientRect().top ??
						Infinity) < 140
			);
			setCurrent(read.at(-1)?.id ?? null);
		};

		update();
		window.addEventListener("scroll", update, { passive: true });
		return () => window.removeEventListener("scroll", update);
	}, [headings]);

	return (
		<ul>
			{headings.map(heading => (
				<li key={heading.id}>
					<a
						href={`#${heading.id}`}
						aria-current={current === heading.id ? "location" : undefined}
						className={cn(
							"block rounded-md py-1.5 pr-2 text-[15px] leading-[1.4] transition-colors hover:text-foreground",
							heading.depth === 3 ? "pl-7" : "pl-3",
							current === heading.id
								? "font-semibold text-lilac"
								: "text-muted-foreground"
						)}
					>
						{heading.title}
					</a>
				</li>
			))}
		</ul>
	);
}
