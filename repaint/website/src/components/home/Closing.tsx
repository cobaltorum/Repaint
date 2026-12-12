import type { CSSProperties } from "react";
import { Button } from "@/components/ui/Button";
import type { SiteLinks } from "@/lib/Site";

/** The drips off the band's bottom edge: where each hangs (% across), how wide and how long. */
const DRIPS: readonly (readonly [number, number, number])[] = [
	[6, 26, 54],
	[14, 18, 92],
	[27, 34, 40],
	[39, 20, 120],
	[52, 28, 64],
	[63, 16, 86],
	[74, 30, 48],
	[86, 22, 104],
	[95, 18, 58]
];

/**
 * The last screen: a band of fresh blurple paint, still wet enough to drip, and the way in.
 */
export function Closing({ links }: { readonly links: SiteLinks }) {
	return (
		<section className="relative mt-16 mb-36 bg-primary text-white">
			<div className="rise mx-auto flex max-w-[760px] flex-col items-center px-6 py-28 text-center">
				<img
					src="/branding/repaint.png"
					alt=""
					width={76}
					height={76}
					className="drop-shadow-[0_6px_14px_rgb(0_0_0/0.3)]"
				/>
				<h2 className="mt-7 text-[40px] leading-[1.02] font-extrabold tracking-[-0.045em] text-balance sm:text-[64px]">
					Ready for a fresh coat?
				</h2>
				<p className="mt-5 text-[19px] leading-[1.6] text-white/85">
					Add Repaint, switch on what you need, and let it handle the touch-ups.
				</p>
				<div className="mt-9 flex flex-wrap justify-center gap-3">
					{links.invite && (
						<Button
							asChild
							size="lg"
							className="bg-white text-primary shadow-[0_3px_0_rgb(0_0_0/0.2)] hover:bg-mist"
						>
							<a href={links.invite}>Add to Discord</a>
						</Button>
					)}
				</div>
			</div>
			<div
				aria-hidden="true"
				className="pointer-events-none absolute inset-x-0 top-full h-[120px] overflow-hidden"
			>
				{DRIPS.map(([left, width, length]) => (
					<span
						key={left}
						className="absolute top-0 block rounded-b-full bg-primary"
						style={{ left: `${left}%`, width, height: length } as CSSProperties}
					/>
				))}
			</div>
		</section>
	);
}
