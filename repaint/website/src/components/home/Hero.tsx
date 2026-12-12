import { Button } from "@/components/ui/Button";
import type { SiteLinks } from "@/lib/Site";

/**
 * The top of the home page, with Rhenium's entrance: the bucket drops in large and blurred, and
 * the words slide up after it. It plays once, in CSS,
 * as the page loads; visitors who prefer less motion get it already landed.
 */
export function Hero({ links }: { readonly links: SiteLinks }) {
	return (
		<section className="relative isolate flex min-h-[calc(100svh-59px)] items-center justify-center overflow-hidden px-6 pt-16 pb-24">
			<div className="flex max-w-[880px] flex-col items-center text-center">
				<img
					src="/branding/repaint.png"
					alt=""
					width={212}
					height={212}
					className="hero-logo size-[160px] drop-shadow-[0_10px_24px_rgb(0_0_0/0.45)] sm:size-[212px]"
				/>
				<h1 className="hero-line mt-10 text-[46px] leading-[1.02] font-extrabold tracking-[-0.045em] text-balance [text-shadow:0_3px_0_rgb(71_82_196/0.6),0_14px_36px_rgb(0_0_0/0.55)] sm:text-[76px]">
					The moderator that never misses a spot.
				</h1>
				<p
					className="hero-line mt-6 max-w-[620px] text-[18px] leading-[1.55] text-muted-foreground sm:text-[20px]"
					style={{ animationDelay: "820ms" }}
				>
					Repaint reads what people mean, not just what they type.
				</p>
				<div
					className="hero-line mt-10 flex flex-wrap justify-center gap-3"
					style={{ animationDelay: "900ms" }}
				>
					{links.invite && (
						<Button asChild size="lg">
							<a href={links.invite}>Add to Discord</a>
						</Button>
					)}
				</div>
			</div>
		</section>
	);
}
