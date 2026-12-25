import type { CSSProperties } from "react";
import { cn } from "@/lib/Utils";

/**
 * One drip in a band of paint's lower edge.
 */
export interface Drip {
	/** Its centre. */
	readonly x: number;
	/** Half its width, which is also its rounded end's radius. */
	readonly radius: number;
	/** How far down its end reaches. */
	readonly end: number;
	/** Whether a droplet has fallen from it. */
	readonly droplet?: boolean;
}

/**
 * Draws a band of paint from the top edge down to its drips, as one outline. From each dip the edge
 * leaves level, turns down into a drip's side, rounds its end, and climbs back up to level at the
 * next dip, so each drip flares where it leaves the band and the dips between are rounded, as
 * poured paint looks.
 *
 * @param width How wide the band is.
 * @param drips Its drips, left to right.
 * @param valleys How far down each dip sits, from before the first drip to after the last.
 * @returns The path.
 */
export function dripEdge(
	width: number,
	drips: readonly Drip[],
	valleys: readonly number[]
): string {
	const valley = (index: number): number => valleys[index] ?? valleys[0] ?? 0;
	let path = `M0 0V${valley(0)}`;

	for (const [index, drip] of drips.entries()) {
		const left = drip.x - drip.radius;
		const right = drip.x + drip.radius;
		const next = drips[index + 1];
		const nextValley = next ? (right + next.x - next.radius) / 2 : width;
		const from = valley(index);
		const to = valley(index + 1);
		const neck = drip.end - drip.radius;

		path += `C${left} ${from} ${left} ${from + (neck - from) * 0.35} ${left} ${neck}`;
		path += `A${drip.radius} ${drip.radius} 0 0 0 ${right} ${neck}`;
		path += `C${right} ${to + (neck - to) * 0.35} ${right} ${to} ${nextValley} ${to}`;
	}

	return `${path}V0Z`;
}

/**
 * The drawing's size. It's drawn once and scaled to the window's width, cropping at the sides on
 * narrow screens.
 */
const WIDTH = 1600;
const HEIGHT = 1000;

/**
 * How far down the dips between drips sit, as one wave so the edge isn't ruler-straight.
 */
const VALLEYS = [
	162, 174, 158, 180, 166, 154, 176, 164, 182, 160, 170, 156, 178, 166, 172, 160, 168
];

/**
 * The drips along the edge, left to right: mostly short, a few long, two with a fallen droplet.
 */
const DRIPS: readonly Drip[] = [
	{ x: 55, radius: 20, end: 275 },
	{ x: 160, radius: 16, end: 220 },
	{ x: 250, radius: 24, end: 390 },
	{ x: 350, radius: 15, end: 210 },
	{ x: 440, radius: 22, end: 305 },
	{ x: 550, radius: 26, end: 500, droplet: true },
	{ x: 665, radius: 16, end: 230 },
	{ x: 755, radius: 21, end: 335 },
	{ x: 860, radius: 15, end: 205 },
	{ x: 950, radius: 25, end: 435 },
	{ x: 1065, radius: 18, end: 255 },
	{ x: 1160, radius: 23, end: 380, droplet: true },
	{ x: 1275, radius: 15, end: 215 },
	{ x: 1370, radius: 24, end: 325 },
	{ x: 1475, radius: 18, end: 245 },
	{ x: 1560, radius: 17, end: 295 }
];

/**
 * The band's outline, worked out once.
 */
const BAND = dripEdge(WIDTH, DRIPS, VALLEYS);

/**
 * Paint poured along the top of the page, its edge running into drips of different lengths, with
 * a darker rim under its edge like the logo's own offset shadow. Faint enough to sit behind anything.
 */
export function PaintDrips({ className }: { readonly className?: string }) {
	return (
		<svg
			aria-hidden="true"
			viewBox={`0 0 ${WIDTH} ${HEIGHT}`}
			preserveAspectRatio="xMidYMin slice"
			className={cn("pointer-events-none absolute inset-0 size-full", className)}
		>
			{/* The opacity is on the group, so the paint and its rim never double up where they meet. */}
			<g opacity={0.08}>
				<g className="fill-paint-shadow" transform="translate(0 8)">
					<path d={BAND} />
					{DRIPS.filter(drip => drip.droplet).map(drip => (
						<circle
							key={drip.x}
							cx={drip.x}
							cy={drip.end + drip.radius * 1.5}
							r={drip.radius * 0.62}
						/>
					))}
				</g>
				<g className="fill-paint">
					<path d={BAND} />
					{DRIPS.filter(drip => drip.droplet).map(drip => (
						<circle
							key={drip.x}
							cx={drip.x}
							cy={drip.end + drip.radius * 1.5}
							r={drip.radius * 0.62}
						/>
					))}
				</g>
			</g>
		</svg>
	);
}

/**
 * The droplets thrown out by each splash, and which way each goes.
 */
const SPRAY = ["-9px", "8px"];

/**
 * Repaint's loader in place of a spinner: a paintbrush tilted like a backslash, head up on the left. A drop swells at its tip, lets
 * go, falls, and splashes on the ground, spreading flat and throwing out two droplets as it fades.
 */
export function PaintLoader({
	label,
	className,
	"aria-hidden": hidden
}: {
	readonly label: string;
	readonly className?: string;
	readonly "aria-hidden"?: boolean;
}) {
	return (
		<div
			role="status"
			aria-hidden={hidden}
			className={cn("grid place-items-center text-lilac", className)}
		>
			<svg viewBox="-4 0 40 56" aria-hidden="true" className="h-16 w-12 fill-current">
				{/* The handle, ferrule, and paint-soaked bristles, head up on the left like a backslash. */}
				<g transform="rotate(140 16 18)">
					<rect x="14" y="0" width="4" height="14" rx="2" className="fill-primary" />
					<rect
						x="12.5"
						y="13"
						width="7"
						height="6"
						rx="1"
						className="fill-[#c9cde0]"
					/>
					<rect x="12.5" y="16" width="7" height="1" className="fill-[#686e94]" />
					<path d="M12.5 19h7v2.5c0 2.5-1.8 4.3-3.5 5.5-1.7-1.2-3.5-3-3.5-5.5Z" />
				</g>
				{/* The drop drips off the underside of the head, and splashes below it. */}
				<g transform="translate(-8 -15.5)">
					<path
						d="M20 34c2 2.6 3 4.2 3 5.6a3 3 0 0 1-6 0c0-1.4 1-3 3-5.6Z"
						className="origin-top animate-[paint-brush-drop_1.1s_infinite] [transform-box:fill-box]"
					/>
					<ellipse
						cx="20"
						cy="58.6"
						rx="7"
						ry="1.8"
						className="origin-center animate-[paint-splash_1.1s_ease-out_infinite] [transform-box:fill-box]"
					/>
					{SPRAY.map(x => (
						<circle
							key={x}
							cx="20"
							cy="57.6"
							r="1.3"
							style={{ "--spray": x } as CSSProperties}
							className="animate-[paint-spray_1.1s_ease-out_infinite]"
						/>
					))}
				</g>
			</svg>
			<span className="sr-only">{label}</span>
		</div>
	);
}

/**
 * The roller that paints a server's pages onto the screen when it opens: a light blurple nap on a
 * frame, turned 45° to sweep from the bottom-left corner to the top-right. It waits off-screen;
 * navigating with the "paint-roll" view transition carries it across while the new page is revealed
 * behind it along a diagonal edge (see globals.css). Its 640px box holds the whole roller, centred,
 * since a view transition only moves what's inside an element's box.
 */
export function PaintRoller() {
	return (
		<div
			aria-hidden="true"
			className="pointer-events-none fixed -top-[640px] -left-[640px] size-[640px] [view-transition-name:paint-roller]"
		>
			<div className="absolute top-1/2 left-1/2 -rotate-45">
				{/* The cylinder, shaded round, centred on the paint's edge. */}
				<div className="absolute -top-[150px] -left-7 h-[300px] w-14 rounded-[18px] bg-[repeating-linear-gradient(90deg,rgb(255_255_255/0.2)_0_2px,transparent_2px_14px),linear-gradient(90deg,#7d87ef,var(--lilac)_35%,var(--mist)_55%,var(--lilac)_75%,#7d87ef)] shadow-[6px_8px_22px_rgb(0_0_0/0.4)]" />
				{/* The frame: out of the cylinder's lower end, back behind it, to the grip. */}
				<div className="absolute top-[148px] -left-[3px] h-7 w-1.5 rounded-full bg-[#c9cde0]" />
				<div className="absolute top-[170px] -left-36 h-1.5 w-36 rounded-full bg-[#c9cde0] shadow-[0_2px_0_rgb(0_0_0/0.25)]" />
				<div className="absolute top-[163px] -left-60 h-5 w-24 rounded-full bg-topbar shadow-[0_3px_0_rgb(0_0_0/0.35)]" />
			</div>
		</div>
	);
}
