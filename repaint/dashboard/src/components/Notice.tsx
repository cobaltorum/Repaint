import type { ReactNode } from "react";

/**
 * A full-page message, for errors and missing pages.
 */
export function Notice({
	title,
	body,
	children
}: {
	readonly title: string;
	readonly body: string;
	readonly children: ReactNode;
}) {
	return (
		<main className="drafting grid min-h-dvh place-items-center p-6">
			<div className="grid max-w-md justify-items-center gap-3 text-center">
				<img src="/branding/drawn.svg" alt="" className="size-16" />
				<h1 className="text-3xl font-bold tracking-tight">{title}</h1>
				<p className="text-lg text-muted-foreground" role="alert">
					{body}
				</p>
				<div className="mt-2">{children}</div>
			</div>
		</main>
	);
}
