import { Link, Outlet, createFileRoute } from "@tanstack/react-router";
import { DocsLayout } from "@/components/docs/Layout";
import { SearchButton } from "@/components/docs/SearchBox";
import { Button } from "@/components/ui/Button";

export const Route = createFileRoute("/docs")({
	component: () => (
		<DocsLayout>
			<Outlet />
		</DocsLayout>
	),
	notFoundComponent: () => (
		<DocsLayout>
			<MissingPage />
		</DocsLayout>
	)
});

/**
 * Shown for an address no page has, with the ways on.
 */
export function MissingPage() {
	return (
		<main className="max-w-[560px] pt-16 pb-32">
			<h1 className="text-[36px] leading-[1.1] font-bold tracking-[-0.03em]">
				There's no page here
			</h1>
			<p className="mt-4 text-[19px] leading-[1.55] text-muted-foreground">
				It may have moved. Search for what you need, or start from the list of every
				page.
			</p>
			<SearchButton isLarge className="mt-8" />
			<Button asChild variant="secondary" className="mt-4">
				<Link to="/docs">See all docs</Link>
			</Button>
		</main>
	);
}
