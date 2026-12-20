import { Link } from "@tanstack/react-router";
import { Button } from "@/components/ui/Button";
import type { SiteLinks } from "@/lib/Site";
import { Strokes } from "./Strokes";

/**
 * The way in once more, for whoever read this far.
 */
export function Closing({ links }: { readonly links: SiteLinks }) {
	return (
		<section className="fade mx-auto max-w-[1320px] px-6 py-10">
			<div className="scene relative isolate overflow-hidden rounded-[20px] px-6 py-16 text-center text-white">
				<Strokes />
				<div className="flex flex-col items-center">
					<h2 className="text-[30px] leading-[1.1] font-bold tracking-[-0.03em] text-balance sm:text-[38px]">
						Add Repaint to your server
					</h2>
					<p className="mt-3 text-[18px] leading-[1.6]">
						The{" "}
						<Link
							to="/docs/$"
							params={{ _splat: "start/first-setup" }}
							className="font-semibold underline underline-offset-4"
						>
							setup guide
						</Link>{" "}
						takes about twenty minutes.
					</p>
					{links.invite && (
						<Button
							asChild
							size="lg"
							className="mt-7 bg-white text-deep hover:bg-mist"
						>
							<a href={links.invite}>Add to Discord</a>
						</Button>
					)}
				</div>
			</div>
		</section>
	);
}
