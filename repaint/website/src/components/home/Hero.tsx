import type { CSSProperties } from "react";
import { Link } from "@tanstack/react-router";
import { Button } from "@/components/ui/Button";
import type { SiteLinks } from "@/lib/Site";
import { Strokes } from "./Strokes";

/**
 * The top of the home page. Paint is rolled on behind the words and the bucket as they fade in.
 */
export function Hero({ links }: { readonly links: SiteLinks }) {
	return (
		<section className="scene relative isolate overflow-hidden text-white">
			<Strokes />
			<div className="mx-auto flex max-w-[1320px] flex-col gap-7 px-6 py-10 sm:flex-row-reverse sm:items-center sm:justify-between sm:py-14">
				<img
					src="/branding/repaint.png"
					alt=""
					width={250}
					height={250}
					style={{ "--at": "350ms" } as CSSProperties}
					className="fade -ml-3 size-[120px] sm:ml-0 sm:size-[190px] lg:size-[250px]"
				/>
				<div>
					<h1
						style={{ "--at": "100ms" } as CSSProperties}
						className="fade text-[min(10vw,46px)] leading-[1.02] font-extrabold tracking-[-0.045em] [text-shadow:0_3px_0_var(--deep)] lg:text-[76px]"
					>
						Servers get messy.
						<br />
						Repaint yours.
					</h1>
					<div
						className="fade mt-8 flex flex-wrap gap-3"
						style={{ "--at": "220ms" } as CSSProperties}
					>
						{links.invite && (
							<Button
								asChild
								size="lg"
								className="bg-white text-deep hover:bg-mist"
							>
								<a href={links.invite}>Add to Discord</a>
							</Button>
						)}
						<Button asChild size="lg" className="bg-black/30 hover:bg-black/45">
							<Link to="/docs">Read the docs</Link>
						</Button>
					</div>
				</div>
			</div>
		</section>
	);
}
