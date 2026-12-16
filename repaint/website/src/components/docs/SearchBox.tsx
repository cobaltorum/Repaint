import {
	createContext,
	useContext,
	useDeferredValue,
	useEffect,
	useMemo,
	useState,
	type KeyboardEvent,
	type ReactNode
} from "react";
import { useNavigate } from "@tanstack/react-router";
import { Search } from "lucide-react";
import { Dialog } from "radix-ui";
import { PAGES, sectionOf } from "@/docs/Navigation";
import type { SearchResult, searchDocs } from "@/docs/SearchIndex";
import { cn } from "@/lib/Utils";

/** What's offered before anything is typed: where most people are headed. */
const SUGGESTED = [
	"start/first-setup",
	"guides/stop-a-raid",
	"guides/block-scams-and-spam",
	"moderation/punishments",
	"custom-commands/first-command",
	"server/troubleshooting"
];

const SearchContext = createContext<() => void>(() => undefined);

/** Starts downloading what the search reads, which is large enough to leave out until it's wanted. */
const loadIndex = () => import("@/docs/SearchIndex");

/**
 * The search over the whole docs, opened by any button inside, Ctrl K or the slash key.
 */
export function DocsSearch({ children }: { readonly children: ReactNode }) {
	const [isOpen, setOpen] = useState(false);

	useEffect(() => {
		const open = (event: globalThis.KeyboardEvent) => {
			const isTyping =
				event.target instanceof HTMLElement &&
				event.target.closest("input, textarea, select, [contenteditable]") !== null;
			const isShortcut =
				(event.key.toLowerCase() === "k" && (event.ctrlKey || event.metaKey)) ||
				(event.key === "/" && !isTyping && !event.ctrlKey && !event.metaKey);
			if (!isShortcut) return;

			event.preventDefault();
			setOpen(true);
		};

		window.addEventListener("keydown", open);
		return () => window.removeEventListener("keydown", open);
	}, []);

	return (
		<SearchContext value={() => setOpen(true)}>
			{children}
			<Dialog.Root open={isOpen} onOpenChange={setOpen}>
				<Dialog.Portal>
					<Dialog.Overlay className="docs-overlay fixed inset-0 z-50 bg-black/60" />
					<Dialog.Content
						aria-describedby={undefined}
						className="docs-search fixed top-[max(12px,10vh)] left-1/2 z-50 flex max-h-[min(640px,80vh)] w-[calc(100vw-24px)] max-w-[680px] flex-col overflow-hidden rounded-[16px] border bg-popover shadow-[0_24px_80px_rgb(0_0_0/0.55)]"
					>
						<Dialog.Title className="sr-only">Search the docs</Dialog.Title>
						<SearchPanel onDone={() => setOpen(false)} />
					</Dialog.Content>
				</Dialog.Portal>
			</Dialog.Root>
		</SearchContext>
	);
}

/**
 * A button that opens the search, looking like the field it opens.
 */
export function SearchButton({
	isLarge = false,
	className
}: {
	readonly isLarge?: boolean;
	readonly className?: string;
}) {
	const open = useContext(SearchContext);

	return (
		<button
			type="button"
			onClick={open}
			onPointerEnter={() => void loadIndex()}
			onFocus={() => void loadIndex()}
			className={cn(
				"shrink-0 flex w-full cursor-pointer items-center gap-3 rounded-[10px] bg-input text-left text-subtle transition-colors duration-150 hover:bg-control-hover",
				isLarge ? "h-14 px-5 text-[18px]" : "h-11 px-3.5 text-[16px]",
				className
			)}
		>
			<Search aria-hidden="true" className={isLarge ? "size-6" : "size-5"} />
			<span className="flex-1">Search the docs</span>
			<kbd className="rounded-[6px] bg-background/60 px-2 py-0.5 font-sans text-[13.5px] font-semibold text-muted-foreground max-sm:hidden">
				Ctrl K
			</kbd>
		</button>
	);
}

/**
 * The field and its results. Arrow keys move through them and Enter opens one.
 */
function SearchPanel({ onDone }: { readonly onDone: () => void }) {
	const navigate = useNavigate();
	const [query, setQuery] = useState("");
	const [active, setActive] = useState(0);
	const [search, setSearch] = useState<typeof searchDocs | null>(null);
	const [hasFailed, setFailed] = useState(false);
	const deferred = useDeferredValue(query);

	useEffect(() => {
		loadIndex().then(
			module => setSearch(() => module.searchDocs),
			() => setFailed(true)
		);
	}, []);

	const isEmpty = deferred.trim() === "";
	const results = useMemo<readonly SearchResult[]>(
		() =>
			isEmpty
				? SUGGESTED.map(slug => {
						const page = PAGES.find(entry => entry.slug === slug)!;

						return {
							href: `/docs/${slug}`,
							title: page.title,
							trail: sectionOf(slug)!.title,
							text: "",
							keywords: "",
							boost: 0,
							excerpt: page.description
						};
					})
				: (search?.(deferred) ?? []),
		[deferred, isEmpty, search]
	);

	const open = (result: SearchResult | undefined) => {
		if (!result) return;

		const [path, hash] = result.href.split("#");
		onDone();
		void navigate({ to: path as "/", hash });
	};

	const move = (event: KeyboardEvent) => {
		if (event.key === "Enter") {
			event.preventDefault();
			return open(results[active]);
		}
		if ((event.key !== "ArrowDown" && event.key !== "ArrowUp") || !results.length) return;

		event.preventDefault();
		const step = event.key === "ArrowDown" ? 1 : -1;
		const next = (active + step + results.length) % results.length;
		setActive(next);
		document.getElementById(`docs-result-${next}`)?.scrollIntoView({ block: "nearest" });
	};

	return (
		<>
			<div className="flex items-center gap-3 border-b px-5">
				<Search aria-hidden="true" className="size-5 shrink-0 text-subtle" />
				<input
					autoFocus
					type="text"
					role="combobox"
					aria-label="Search the docs"
					aria-expanded={results.length > 0}
					aria-controls="docs-results"
					aria-activedescendant={
						results.length ? `docs-result-${active}` : undefined
					}
					autoComplete="off"
					spellCheck={false}
					value={query}
					onChange={event => {
						setQuery(event.target.value);
						setActive(0);
					}}
					onKeyDown={move}
					placeholder="Try “mute length” or “raid”"
					className="h-16 min-w-0 flex-1 bg-transparent text-[19px] text-foreground outline-none placeholder:text-subtle"
				/>
				<Dialog.Close className="cursor-pointer rounded-[8px] px-2.5 py-1.5 text-[15px] font-semibold text-subtle transition-colors hover:bg-secondary hover:text-foreground">
					Close
				</Dialog.Close>
			</div>
			<p
				role="status"
				className={cn(
					"px-5 pt-4 text-[15px] text-subtle",
					!isEmpty && results.length > 0 && "sr-only"
				)}
			>
				{isEmpty
					? "People often look for"
					: hasFailed
						? "The search couldn't be loaded. Reload the page to try again."
						: !search
							? "Loading the search…"
							: results.length
								? `${results.length} results`
								: `Nothing matches “${deferred.trim()}”. Try fewer words, or a word from the dashboard.`}
			</p>
			<ul
				id="docs-results"
				role="listbox"
				aria-label="Results"
				className="min-h-0 flex-1 overflow-y-auto p-2"
			>
				{results.map((result, index) => (
					<li
						key={`${result.href}:${result.title}`}
						id={`docs-result-${index}`}
						role="option"
						aria-selected={index === active}
						onPointerMove={() => setActive(index)}
						onClick={() => open(result)}
						className={cn(
							"cursor-pointer scroll-my-2 rounded-[10px] px-4 py-3",
							index === active && "bg-secondary"
						)}
					>
						<span className="flex items-baseline justify-between gap-4">
							<span className="min-w-0 truncate text-[17px] font-semibold text-foreground">
								<Marked text={result.title} words={deferred} />
							</span>
							<span className="shrink-0 truncate text-[14px] text-subtle max-sm:hidden">
								{result.trail}
							</span>
						</span>
						{result.excerpt && (
							<span className="mt-0.5 line-clamp-2 text-[15.5px] leading-[1.5] text-muted-foreground">
								<Marked text={result.excerpt} words={deferred} />
							</span>
						)}
					</li>
				))}
			</ul>
		</>
	);
}

/**
 * Text with the searched words standing out.
 */
function Marked({ text, words }: { readonly text: string; readonly words: string }) {
	const parts = words
		.trim()
		.split(/\s+/)
		.filter(Boolean)
		.map(word => word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
	if (!parts.length) return text;

	return text.split(new RegExp(`(${parts.join("|")})`, "gi")).map((part, index) =>
		index % 2 ? (
			<mark key={index} className="bg-transparent font-bold text-lilac">
				{part}
			</mark>
		) : (
			part
		)
	);
}
