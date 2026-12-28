import { Fragment, useRef, useState, type ComponentProps, type ReactNode } from "react";
import { Link } from "@tanstack/react-router";
import type { MDXComponents } from "mdx/types";
import { Check, ChevronRight, Copy, Info, Lightbulb, LinkIcon, TriangleAlert } from "lucide-react";
import { cn } from "@/lib/Utils";
import {
	BanRequest,
	CaseAlert,
	Chat,
	MessageReport,
	MissingArgument,
	Person,
	Punished,
	Repaint,
	Says
} from "./Examples";
import { CommandIndex, Limits, MessageVariables, Signals, Variables } from "./Reference";
import { ScoreDemo } from "./ScoreDemo";

/**
 * A link in a guide. Links inside the site don't reload it.
 */
function Anchor({ href = "", children, ...props }: ComponentProps<"a">) {
	if (!href.startsWith("/"))
		return (
			<a href={href} rel="noreferrer" {...props}>
				{children}
			</a>
		);

	const [path, hash] = href.split("#");

	return (
		<Link to={path as "/"} hash={hash} {...props}>
			{children}
		</Link>
	);
}

/**
 * A heading with a link to itself.
 */
function heading(Tag: "h2" | "h3") {
	return function Heading({ id, children }: ComponentProps<"h2">) {
		return (
			<Tag id={id} className="group">
				<a href={`#${id}`} className="docs-heading">
					{children}
					<LinkIcon
						aria-hidden="true"
						className="ml-2 inline size-[0.7em] text-subtle opacity-0 transition-opacity group-focus-within:opacity-100 group-hover:opacity-100"
					/>
				</a>
			</Tag>
		);
	};
}

/**
 * A block of code, with a button that copies it.
 */
function CodeBlock({ children, className, style: _style, ...props }: ComponentProps<"pre">) {
	const block = useRef<HTMLPreElement>(null);
	const [isCopied, setCopied] = useState(false);

	const copy = async () => {
		await navigator.clipboard.writeText(block.current?.textContent ?? "");
		setCopied(true);
		setTimeout(() => setCopied(false), 1_500);
	};

	return (
		<div className="group relative my-6">
			<pre
				ref={block}
				tabIndex={0}
				className={cn(
					"overflow-x-auto rounded-lg border bg-topbar p-5 pr-14 font-mono text-[14.5px] leading-[1.65]",
					// Commands and templates wrap on a phone, where the button would cover their end.
					!className?.includes("shiki") &&
						"max-sm:break-words max-sm:whitespace-pre-wrap",
					className
				)}
				{...props}
			>
				{children}
			</pre>
			<button
				type="button"
				onClick={() => void copy().catch(() => setCopied(false))}
				aria-label={isCopied ? "Copied" : "Copy code"}
				className="absolute top-2.5 right-2.5 grid size-10 cursor-pointer place-items-center rounded-lg bg-secondary text-muted-foreground transition-colors hover:bg-control-hover hover:text-foreground"
			>
				{isCopied ? (
					<Check aria-hidden="true" className="size-[18px] text-success" />
				) : (
					<Copy aria-hidden="true" className="size-[18px]" />
				)}
			</button>
		</div>
	);
}

/**
 * A table that scrolls sideways where it doesn't fit.
 */
export function Table({ children }: { readonly children?: ReactNode }) {
	return (
		<div className="docs-table my-6 overflow-x-auto rounded-lg border">
			<table>{children}</table>
		</div>
	);
}

/** The asides a guide can have, by how much they matter. */
const ASIDES = {
	Note: { icon: Info, color: "text-lilac" },
	Tip: { icon: Lightbulb, color: "text-success" },
	Warning: { icon: TriangleAlert, color: "text-warning" }
};

/**
 * Something worth stepping aside for.
 */
function aside(kind: keyof typeof ASIDES) {
	const { icon: Icon, color } = ASIDES[kind];

	return function Aside({ children }: { readonly children: ReactNode }) {
		return (
			<aside
				aria-label={kind}
				className="my-7 flex gap-3.5 rounded-lg bg-card px-5 py-4 text-[16.5px] leading-[1.65]"
			>
				<Icon aria-hidden="true" className={cn("mt-1 size-5 shrink-0", color)} />
				<div className="min-w-0">{children}</div>
			</aside>
		);
	};
}

/**
 * The whole page in a few lines, for whoever only came for the command.
 */
function Short({ children }: { readonly children: ReactNode }) {
	return (
		<section
			aria-label="The short version"
			className="docs-short rounded-lg bg-card px-5 pt-4 pb-5 sm:px-6"
		>
			<p className="text-[15.5px] font-bold text-lilac">The short version</p>
			<div>{children}</div>
		</section>
	);
}

/**
 * Details most readers can skip, folded away until they're wanted. The browser's own find still
 * looks inside, and opens it.
 */
function More({ title, children }: { readonly title: string; readonly children: ReactNode }) {
	return (
		<details className="docs-more group/more">
			<summary className="flex cursor-pointer items-center justify-between gap-4 py-3.5 text-[17.5px] font-semibold text-foreground transition-colors hover:text-mist">
				{title}
				<ChevronRight
					aria-hidden="true"
					className="size-[18px] shrink-0 text-subtle transition-transform duration-200 ease-out-quint group-open/more:rotate-90"
				/>
			</summary>
			<div className="pb-6">{children}</div>
		</details>
	);
}

/**
 * Where a setting is in the dashboard, such as `Moderation › Punishments`.
 */
function Where({ path }: { readonly path: string }) {
	return (
		<span className="rounded-md bg-secondary box-decoration-clone px-2.5 py-1 text-[0.94em] font-semibold text-foreground">
			{path.split(" › ").map((part, index) => (
				<Fragment key={part}>
					{index > 0 && (
						<ChevronRight
							aria-label="then"
							className="mx-1 inline size-3.5 align-[-0.1em] text-subtle"
						/>
					)}
					{part}
				</Fragment>
			))}
		</span>
	);
}

/**
 * A list of settings, each with what it starts as and what it does.
 */
function Options({ children }: { readonly children: ReactNode }) {
	return <dl className="my-6 divide-y border-y">{children}</dl>;
}

/**
 * One setting in a list of them.
 */
function Option({
	name,
	initial,
	children
}: {
	readonly name: string;
	/** What it is before anyone changes it. */
	readonly initial?: string;
	readonly children: ReactNode;
}) {
	return (
		<div className="grid gap-x-8 gap-y-1.5 py-4 sm:grid-cols-[minmax(0,220px)_1fr]">
			<dt className="leading-[1.45] font-semibold text-foreground">
				{name}
				{initial && (
					<span className="block text-[14.5px] font-normal text-subtle">
						Default: {initial}
					</span>
				)}
			</dt>
			<dd className="min-w-0">{children}</dd>
		</div>
	);
}

/**
 * What the guides can use: Markdown's own elements in the site's look, and the docs' components.
 */
export const PROSE: MDXComponents = {
	a: Anchor,
	h2: heading("h2"),
	h3: heading("h3"),
	pre: CodeBlock,
	table: Table,
	BanRequest,
	CaseAlert,
	Chat,
	CommandIndex,
	Limits,
	MessageReport,
	MessageVariables,
	MissingArgument,
	More,
	Note: aside("Note"),
	Option,
	Options,
	Person,
	Punished,
	Repaint,
	Says,
	ScoreDemo,
	Short,
	Signals,
	Tip: aside("Tip"),
	Variables,
	Warning: aside("Warning"),
	Where
};
