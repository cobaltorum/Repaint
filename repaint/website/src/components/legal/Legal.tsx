import type { ReactNode } from "react";
import { cn } from "@/lib/Utils";

/**
 * One section of a legal page.
 */
export interface LegalSection {
	readonly id: string;
	readonly title: string;
	readonly content: ReactNode;
}

/**
 * A legal page: its title and date, a plain summary, a contents list that stays in view on wide
 * screens, and the sections.
 */
export function LegalPage({
	title,
	updated,
	summary,
	sections
}: {
	readonly title: string;
	readonly updated: string;
	readonly summary: ReactNode;
	readonly sections: readonly LegalSection[];
}) {
	return (
		<main className="mx-auto max-w-[1200px] px-6 pt-16 pb-24">
			<header className="max-w-[760px]">
				<h1 className="text-[40px] leading-[1.1] font-bold tracking-[-0.03em] sm:text-[48px]">
					{title}
				</h1>
				<p className="mt-3 text-[15.5px] text-subtle">Last updated {updated}</p>
			</header>
			<div className="mt-12 grid gap-12 lg:grid-cols-[240px_minmax(0,760px)]">
				<nav aria-label="Contents" className="hidden lg:block">
					<ol className="sticky top-24 flex max-h-[calc(100vh-120px)] flex-col gap-1 overflow-y-auto pr-2 text-[14.5px]">
						{sections.map((section, index) => (
							<li key={section.id}>
								<a
									href={`#${section.id}`}
									className="flex gap-2 rounded-[8px] px-2.5 py-1.5 text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground"
								>
									<span className="w-5 shrink-0 text-subtle tabular-nums">
										{index + 1}.
									</span>
									{section.title}
								</a>
							</li>
						))}
					</ol>
				</nav>
				<article className="legal min-w-0">
					<div className="rounded-[14px] border bg-card p-6">
						<h2 className="text-[19px] font-bold">The short version</h2>
						<div className="mt-3 text-[16.5px] leading-[1.65] text-muted-foreground [&_a]:text-lilac [&_a]:underline [&_a]:underline-offset-[3px] [&_li]:mt-2 [&_ul]:list-disc [&_ul]:pl-5">
							{summary}
						</div>
					</div>
					{sections.map((section, index) => (
						<section
							key={section.id}
							id={section.id}
							className="mt-14 scroll-mt-24"
						>
							<h2 className="text-[26px] leading-[1.2] font-bold tracking-[-0.02em]">
								{index + 1}. {section.title}
							</h2>
							<div className="legal-body mt-4">{section.content}</div>
						</section>
					))}
				</article>
			</div>
		</main>
	);
}

/**
 * A table in a legal page, scrolling sideways on narrow screens.
 */
export function LegalTable({
	head,
	rows,
	className
}: {
	readonly head: readonly string[];
	readonly rows: readonly (readonly ReactNode[])[];
	readonly className?: string;
}) {
	return (
		<div className={cn("my-5 overflow-x-auto rounded-[12px] border", className)}>
			<table className="w-full min-w-[620px] text-left text-[15px] leading-[1.55]">
				<thead className="bg-secondary/60">
					<tr>
						{head.map(cell => (
							<th key={cell} scope="col" className="px-4 py-3 font-semibold">
								{cell}
							</th>
						))}
					</tr>
				</thead>
				<tbody className="divide-y">
					{rows.map((row, index) => (
						<tr key={index} className="align-top">
							{row.map((cell, cellIndex) => (
								<td
									key={cellIndex}
									className={cn(
										"px-4 py-3",
										cellIndex === 0
											? "font-medium"
											: "text-muted-foreground"
									)}
								>
									{cell}
								</td>
							))}
						</tr>
					))}
				</tbody>
			</table>
		</div>
	);
}
