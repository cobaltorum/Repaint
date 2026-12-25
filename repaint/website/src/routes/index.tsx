import { createFileRoute, getRouteApi, Link } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";
import type { CSSProperties, ReactNode } from "react";
import { flushSync } from "react-dom";
import { planLimit } from "@/docs/Limits";
import { useScenes } from "@/hooks/Scenes";
import { Bar } from "@/components/Bar";
import { Mail } from "@/components/Mail";
import { originOf } from "@/lib/Head";
import { pageHead } from "@/lib/Site";
import styles from "@/styles/home.css?url";

const rootRoute = getRouteApi("__root__");

/**
 * Starts a refresh at the top, where the opening plays, instead of at the last section jumped to.
 * The browser decides where to scroll before any script runs, so it's told not to as the page is
 * left. The router still puts the page back where it was on going back.
 */
const START_AT_TOP = `addEventListener("pagehide", () => {
	if (location.pathname === "/") history.scrollRestoration = "manual";
});
if (document.readyState === "loading" && performance.getEntriesByType("navigation")[0]?.type === "reload")
	history.replaceState(null, "", location.pathname + location.search);`;

export const Route = createFileRoute("/")({
	head: ({ matches }) => {
		const head = pageHead({
			title: "Repaint",
			description:
				"A free Discord moderation bot that reads disguised words, recognizes banned members on new accounts, and runs commands you build.",
			path: "/",
			origin: originOf(matches)
		});

		return {
			...head,
			links: [...head.links, { rel: "stylesheet", href: styles }],
			scripts: [{ children: START_AT_TOP }]
		};
	},
	component: HomePage
});

const PAINTS = ["blurple", "brick", "bottle", "plum"] as const;
type Paint = (typeof PAINTS)[number];

const SECTIONS = [
	["home", "Home"],
	["disguises", "Disguises"],
	["features", "What it does"],
	["plans", "Plans"]
] as const;

const PROMISES = [
	[
		"No, the nitro isn't free",
		"Scam links, invite spam and the same message pasted ten times can all go, and whoever sent them can sit in a mute."
	],
	[
		"“But what did I do?”",
		"Pull up the infraction and show them. Save their messages as proof, and deleting them later won't help."
	],
	[
		"Forty reports, one message",
		"When everyone reports the same thing, your mods get it once, in the same queue as ban requests and AI cases."
	],
	[
		"Chat's too fast to read",
		"Repaint can learn how busy a channel normally is, slow it down when it boils over, and let go once it's calm."
	]
] as const;

const LIMITS = (
	[
		["Auto moderation rules", "automod_rules"],
		["Custom commands", "custom_commands"],
		["Messages kept for logs", "message_age_days"],
		["Transcripts kept for", "transcript_retention_days"],
		["Audit log kept for", "audit_log_retention_days"]
	] as const
).map(([label, key]) => ({ label, values: planLimit(key).values }));

/** Ways to hide "free nitro", named like the switches that catch them. */
const DISGUISES = [
	["sly.fox", "fr33 n1tr0 in my bio", "Leetspeak"],
	["giftbot", "frее nіtrо, first 50 only", "Look-alike letters"],
	["n.o.v.a", "f r e e   n i t r o", "Spaced-out letters"],
	["juno2", "f\u200br\u200be\u200be n\u200bi\u200bt\u200br\u200bo, dm me", "Hidden characters"]
] as const;

/**
 * A stroke of paint behind something. With `rolls`, it's rolled on as it appears.
 */
function Dab({
	children,
	className = "",
	rolls = false,
	style
}: {
	readonly children: ReactNode;
	readonly className?: string;
	readonly rolls?: boolean;
	readonly style?: CSSProperties;
}) {
	return (
		<span className={`dab ${rolls ? "roll" : ""} ${className}`} style={style}>
			<svg viewBox="0 0 400 60" preserveAspectRatio="none" aria-hidden="true">
				<path d="M7 4C40 0 120 3 210 1.5S370 1 391 4C397 5 396 9 392 10L398 12C402 14 399 18 394 18L397 24C400 27 398 31 394 32L399 37C402 40 398 44 393 43L396 49C397 54 392 57 386 57C300 60 200 56 120 58.5S30 60 8 56C2 55 1 49 5 47L2 41C-1 38 1 33 5 33L1 26C-1 22 2 18 6 18L3 12C1 8 3 5 7 4Z" />
				<path
					d="M390 15L399 14.6M387 28L399 28.4M391 46L398 46.4M2 22L9 21.8M1 43L8 43.2"
					fill="none"
					stroke="var(--paper)"
					strokeWidth="1.1"
					strokeLinecap="round"
				/>
			</svg>
			<span>{children}</span>
		</span>
	);
}

/**
 * Messages that come in one at a time, each crossed out and named by its disguise.
 */
function Disguises() {
	return (
		<div className="panel scene">
			{DISGUISES.map(([who, text, disguise], index) => (
				<div
					key={who}
					className="said"
					style={{ "--beat": `${index * 950}ms` } as CSSProperties}
				>
					<b>{who}</b>
					<span className="caught whitespace-pre-wrap">{text}</span>
					<Dab rolls className="w-fit px-4 py-1.5 text-[15px] font-semibold">
						{disguise}
					</Dab>
				</div>
			))}
		</div>
	);
}

/** When a feature's paint goes on, counted from when its drawing is reached. */
const at = (ms: number) => ({ "--at": `${ms}ms` }) as CSSProperties;

/** A pile-on without one banned word, and what the AI calls it. */
function PileOn() {
	return (
		<div className="w-full max-w-[340px]">
			<div className="relative grid gap-3 pr-7 text-[17px]">
				{[
					["rook", "oh great, mo's back"],
					["juno", "just ignore mo lol"],
					["pixel", "everyone else does"]
				].map(([who, text]) => (
					<p key={who} className="grid grid-cols-[64px_1fr] gap-3">
						<b>{who}</b>
						{text}
					</p>
				))}
				<span className="bracket inked" style={at(300)} />
			</div>
			<Dab
				rolls
				className="mt-5 ml-auto block w-fit px-4 py-1.5 text-[16px] font-semibold"
				style={at(700)}
			>
				Case 42: Harassment
			</Dab>
		</div>
	);
}

/** An escalation ladder, as stairs. */
function Stairs() {
	return (
		<ol className="flex w-full max-w-[400px] items-end">
			{[
				["3 warnings", "Muted for a day", 78],
				["5 warnings", "Muted for a week", 128],
				["7 warnings", "Banned", 178]
			].map(([count, result, height], index) => (
				<li key={count} className="stair" style={{ minHeight: height }}>
					{index === 2 && <span className="stair-paint inked" style={at(400)} />}
					<b className="block text-[16px] leading-[1.25]">{result}</b>
					<span className="text-[15px] text-[color:var(--pencil)]">{count}</span>
				</li>
			))}
		</ol>
	);
}

/** The steps that make a game, named as in the editor, and the game. */
function Game() {
	return (
		<div className="flex w-full max-w-[520px] flex-wrap items-center justify-between gap-6">
			<ol className="grid gap-2.5 text-[16px]">
				{[
					["Repeat", "until someone wins"],
					["Prompt", "nine buttons"],
					["Set variable", "whose turn it is"],
					["Reply", "with the winner"]
				].map(([step, does], index) => (
					<li
						key={step}
						className={index === 1 || index === 2 ? "step ml-6" : "step"}
					>
						<b>{step}</b>{" "}
						<span className="text-[color:var(--pencil)] max-sm:block">
							{does}
						</span>
					</li>
				))}
			</ol>
			<svg
				viewBox="0 0 120 120"
				fill="none"
				strokeWidth="3"
				strokeLinecap="round"
				className="w-[112px] shrink-0 sm:w-[160px]"
				aria-hidden="true"
			>
				<path
					d="M40 4V116M80 4V116M4 40H116M4 80H116"
					stroke="var(--line)"
					strokeWidth="2"
				/>
				<path
					className="inked"
					style={at(400)}
					d="M6 7L114 113"
					stroke="var(--paint)"
					strokeWidth="8"
				/>
				<path
					d="M11 11L29 29M29 11L11 29M51 51L69 69M69 51L51 69M91 91L109 109M109 91L91 109"
					stroke="var(--ink)"
				/>
				<circle cx="60" cy="20" r="10" stroke="var(--ink)" />
				<circle cx="100" cy="20" r="10" stroke="var(--ink)" />
			</svg>
		</div>
	);
}

/** The mute DM, corrected by hand. */
function Rewrite() {
	return (
		<div className="w-full max-w-[440px]" style={{ "--beat": "0ms" } as CSSProperties}>
			<span className="caught block text-[20px]">You've been muted</span>
			<Dab
				rolls
				className="mt-4 block w-fit px-4 py-2 text-[24px] font-bold tracking-[-0.02em]"
				style={at(800)}
			>
				Taking a breather
			</Dab>
			<p className="mt-4 text-[17px] leading-[1.5]">
				hey toast, take an hour off and come back fresh. the canvas isn't going
				anywhere.
			</p>
		</div>
	);
}

/** Purged messages nobody can read, and the link with their key in it. */
function Sealed() {
	return (
		<div className="w-full max-w-[380px]">
			<div className="grid gap-3" aria-hidden="true">
				{["72%", "48%", "86%"].map(width => (
					<span key={width} className="sealed" style={{ width }} />
				))}
			</div>
			<p className="mt-6 flex items-center border-[1.5px] border-[color:var(--line)] py-1.5 pr-1.5 pl-3 text-[16px]">
				<span className="text-[color:var(--pencil)]">…/t/8c1f#</span>
				<Dab rolls className="ml-1 flex-1 px-3 py-1.5 font-semibold" style={at(400)}>
					the key
				</Dab>
			</p>
		</div>
	);
}

/** What Repaint does beyond word lists: a drawing each, with paint only where Repaint acts. */
const FEATURES = [
	{
		title: "Cruel without swearing",
		text: "AI Auto Moderation reads what people mean, then opens a case for your mods to judge. It's off until you turn it on, and your messages never train it.",
		guide: ["See how cases work", "ai/overview"],
		Drawing: PileOn,
		span: "xl:col-span-4"
	},
	{
		title: "Say it how you would",
		text: "Nearly every message Repaint sends can be rewritten, from the DM a muted member gets to the entries in your logs.",
		guide: ["Edit a message", "messages/responses"],
		Drawing: Rewrite,
		span: "xl:col-span-4"
	},
	{
		title: "Purged, but not lost",
		text: "Clear out a channel and keep an encrypted copy. The key is part of the link, so without it even we can't read a word.",
		guide: ["See how transcripts work", "server/storage"],
		Drawing: Sealed,
		span: "xl:col-span-4"
	},
	{
		title: "Warnings that add up",
		text: "Choose what three, five or seven of them lead to. Repaint keeps count, so nobody has to scroll back and check.",
		guide: ["Set up a ladder", "guides/repeat-offenders"],
		Drawing: Stairs,
		span: "xl:col-span-5"
	},
	{
		title: "Yes, you can build tic-tac-toe",
		text: "Or applications, votes and leaderboards. Stack up to 100 steps into your own slash command, without writing any code.",
		guide: ["Build your first command", "custom-commands/first-command"],
		Drawing: Game,
		span: "xl:col-span-7"
	}
] as const;

/**
 * The features on one sheet, divided by ruled lines.
 */
function Features() {
	return (
		<div className="panel mt-7">
			<div className="grid grid-cols-1 gap-px bg-[color:var(--rule)] xl:grid-cols-12">
				{FEATURES.map(({ title, text, guide: [label, slug], Drawing, span }) => (
					<article
						key={title}
						className={`scene flex flex-col bg-[color:var(--paper)] p-6 sm:p-9 ${span}`}
					>
						<div className="grid items-center pb-8 xl:min-h-[250px]">
							<Drawing />
						</div>
						<h3 className="text-[23px] leading-[1.2] font-bold tracking-[-0.025em] text-balance">
							{title}
						</h3>
						<p className="mt-2 max-w-[540px] text-[17px] leading-[1.55] text-[color:var(--pencil)]">
							{text}
						</p>
						<Link
							to="/docs/$"
							params={{ _splat: slug }}
							className="ink-link mt-4 w-fit font-semibold"
						>
							{label}
						</Link>
					</article>
				))}
			</div>
		</div>
	);
}

const BUCKET_BODY =
	"M74.36 76.04V42.44H74.36V43.49A2.31 2.31 0 0 1 69.74 43.49V42.44H67.64V47.06A2.94 2.94 0 0 1 61.76 47.06V42.44H57.56V60.71A3.57 3.57 0 0 1 50.42 60.71V42.44H46.22V52.1A2.94 2.94 0 0 1 40.34 52.1V42.44H35.3V67.85A3.15 3.15 0 0 1 29 67.85V42.44H25.64V76.04Z";
const BUCKET_LINES = [
	"M23.86 35.72A26.52 24.84 0 0 1 42.44 16.11M76.14 35.72A26.52 24.84 0 0 0 57.56 16.11M30 35.72A20.52 18.84 0 0 1 43.1 22.18M70 35.72A20.52 18.84 0 0 0 56.9 22.18",
	"M44.14 15H55.86A1.7 1.7 0 0 1 57.56 16.7V20.7A1.7 1.7 0 0 1 55.86 22.4H44.14A1.7 1.7 0 0 1 42.44 20.7V16.7A1.7 1.7 0 0 1 44.14 15Z",
	"M25.64 42.44V76.04M74.36 42.44V76.04",
	"M23.94 35.72H76.06A2.5 2.5 0 0 1 78.56 38.22V39.94A2.5 2.5 0 0 1 76.06 42.44H74.36V43.49A2.31 2.31 0 0 1 69.74 43.49V42.44H67.64V47.06A2.94 2.94 0 0 1 61.76 47.06V42.44H57.56V60.71A3.57 3.57 0 0 1 50.42 60.71V42.44H46.22V52.1A2.94 2.94 0 0 1 40.34 52.1V42.44H35.3V67.85A3.15 3.15 0 0 1 29 67.85V42.44H23.94A2.5 2.5 0 0 1 21.44 39.94V38.22A2.5 2.5 0 0 1 23.94 35.72Z",
	"M23.94 76.04H76.06A2.5 2.5 0 0 1 78.56 78.54V80.26A2.5 2.5 0 0 1 76.06 82.76H23.94A2.5 2.5 0 0 1 21.44 80.26V78.54A2.5 2.5 0 0 1 23.94 76.04Z"
] as const;

/**
 * The drawing the logo is made from, with its real measurements.
 */
function Blueprint() {
	return (
		<svg viewBox="8 4 88 97" fill="none" aria-hidden="true" className="blueprint">
			<clipPath id="blueprint-body">
				<path d={BUCKET_BODY} />
			</clipPath>
			<g className="blueprint-paint">
				<path d={BUCKET_BODY} fill="var(--paint)" fillOpacity="0.4" />
				<path
					clipPath="url(#blueprint-body)"
					d="M25 43L27 41M25 45.1L29.1 41M25 47.2L31.2 41M25 49.3L33.3 41M25 51.4L35.4 41M25 53.5L37.5 41M25 55.6L39.6 41M25 57.7L41.7 41M25 59.8L43.8 41M25 61.9L45.9 41M25 64L48 41M25 66.1L50.1 41M25 68.2L52.2 41M25 70.3L54.3 41M25 72.4L56.4 41M25 74.5L58.5 41M25 76.6L60.6 41M26.7 77L62.7 41M28.8 77L64.8 41M30.9 77L66.9 41M33 77L69 41M35.1 77L71.1 41M37.2 77L73.2 41M39.3 77L75 41.3M41.4 77L75 43.4M43.5 77L75 45.5M45.6 77L75 47.6M47.7 77L75 49.7M49.8 77L75 51.8M51.9 77L75 53.9M54 77L75 56M56.1 77L75 58.1M58.2 77L75 60.2M60.3 77L75 62.3M62.4 77L75 64.4M64.5 77L75 66.5M66.6 77L75 68.6M68.7 77L75 70.7M70.8 77L75 72.8M72.9 77L75 74.9"
					stroke="var(--paint)"
					strokeWidth="0.8"
				/>
			</g>
			<g className="blueprint-guides" stroke="var(--line)" strokeWidth="0.3">
				<path d="M50 5V88M12 39.08H84M12 79.4H84" strokeDasharray="5 1.2 1 1.2" />
				<path d="M21.44 84.5V96M78.56 84.5V96M80.5 35.72H92M80.5 82.76H92" />
				<path d="M21.44 94H78.56M90 35.72V82.76" />
				<path
					d="M20.64 94.8L22.24 93.2M77.76 94.8L79.36 93.2M89.2 36.52L90.8 34.92M89.2 83.56L90.8 81.96"
					strokeWidth="0.6"
				/>
				<g
					fill="var(--pencil)"
					stroke="var(--paper)"
					strokeWidth="1.6"
					paintOrder="stroke"
					fontSize="3.3"
					fontWeight="600"
					textAnchor="middle"
				>
					<text x="50" y="95.1">
						57.12
					</text>
					<text transform="translate(91.1 59.24) rotate(-90)">47.04</text>
				</g>
			</g>
			<g stroke="var(--ink)" strokeWidth="1.1" strokeLinejoin="round">
				{BUCKET_LINES.map((d, index) => (
					<path
						key={d}
						d={d}
						pathLength={1}
						className="blueprint-line"
						style={{ "--at": `${150 + index * 130}ms` } as CSSProperties}
					/>
				))}
			</g>
		</svg>
	);
}

/** The drips on the logo's bucket: how far across, how wide and how long. */
const LOGO_DRIPS = [
	[29, 6.3, 32.76],
	[40.34, 5.88, 16.8],
	[50.42, 7.14, 26.04],
	[61.76, 5.88, 11.76],
	[69.74, 4.62, 7.56]
] as const;
const LOGO_HANDLE = "M26.48 39.92A23.52 21.84 0 0 1 73.52 39.92";

/**
 * The logo: the same bucket as ever, measurement for measurement, drawn as a blueprint.
 */
function Logo({ size }: { readonly size: number }) {
	return (
		<svg
			viewBox="16 8 68 83"
			height={size}
			width={(size * 68) / 83}
			fill="var(--paper)"
			stroke="var(--ink)"
			strokeWidth="2"
			aria-hidden="true"
			className="shrink-0"
		>
			{/* Where the draughtsman's lines run on past the drawing. */}
			<path
				d="M50 8.500V13M50 85.500V90.500M16 39.100H20M80 39.100H84M16 79.400H20M80 79.400H84"
				stroke="var(--paint-ink)"
				strokeWidth="1.4"
			/>
			<path d={LOGO_HANDLE} fill="none" strokeWidth="8" />
			<path d={LOGO_HANDLE} fill="none" stroke="var(--paper)" strokeWidth="4" />
			<rect x="42.44" y="15" width="15.12" height="7.4" rx="1.7" />
			<rect x="25.64" y="39.92" width="48.72" height="38.64" />
			<rect
				x="26.6"
				y="41"
				width="46.8"
				height="35"
				fill="var(--paint)"
				fillOpacity="0.45"
				stroke="none"
			/>
			<path
				d="M26.6 43.1L28.7 41M26.6 47.3L32.9 41M26.6 51.5L37.1 41M26.6 55.7L41.3 41M26.6 59.9L45.5 41M26.6 64.1L49.7 41M26.6 68.3L53.9 41M26.6 72.5L58.1 41M27.3 76L62.3 41M31.5 76L66.5 41M35.7 76L70.7 41M39.9 76L73.4 42.5M44.1 76L73.4 46.7M48.3 76L73.4 50.9M52.5 76L73.4 55.1M56.7 76L73.4 59.3M60.9 76L73.4 63.5M65.1 76L73.4 67.7M69.3 76L73.4 71.9"
				stroke="var(--paint)"
				strokeWidth="1.7"
			/>
			<g className="logo-paint">
				{LOGO_DRIPS.map(([x, width, length]) => (
					<rect
						key={x}
						x={x}
						y="38.24"
						width={width}
						height={length}
						rx={width / 2}
					/>
				))}
			</g>
			<rect x="21.44" y="35.72" width="57.12" height="6.72" rx="2.5" />
			{/* Opens the rim into the drips, so they're one run of paint. */}
			{LOGO_DRIPS.map(([x, width]) => (
				<rect key={x} x={x + 1} y="39" width={width - 2} height="4.6" stroke="none" />
			))}
			<rect x="21.44" y="76.04" width="57.12" height="6.72" rx="2.5" />
		</svg>
	);
}

/**
 * Makes the jump a link is about to start glide instead. Only for that jump: left on, it would
 * also animate going back, and restoring the scroll on a reload.
 */
function glide() {
	if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;

	const { style } = document.documentElement;
	style.scrollBehavior = "smooth";
	// A scroll that has started keeps gliding without it.
	setTimeout(() => (style.scrollBehavior = ""), 100);
}

/**
 * Where each section is marked on the ruler, then where the paint ends up. They're fixed because
 * the server can't know how long the sections are, and marks that moved to fit would jump.
 */
const MARKS = [0, 0.3, 0.6, 0.9, 1] as const;

/**
 * A ruler down the edge of the page. Paint runs down it as the page is read, faster or slower
 * through each section so it reaches a mark just as its section arrives.
 */
function Ruler() {
	const aside = useRef<HTMLElement>(null);
	const [current, setCurrent] = useState(0);

	useEffect(() => {
		let places: readonly number[] = [];
		let last = window.scrollY;
		let settle: ReturnType<typeof setTimeout>;

		const read = () => {
			const longest = document.documentElement.scrollHeight - window.innerHeight;
			const share = longest > 0 ? Math.min(1, Math.max(0, window.scrollY / longest)) : 0;

			const reached = Math.max(0, places.filter(place => share >= place).length - 1);
			const [from, to] = [places[reached] ?? 0, places[reached + 1] ?? 1];
			const [start, end] = [MARKS[reached] ?? 0, MARKS[reached + 1] ?? 1];
			const along = to > from ? (share - from) / (to - from) : 0;
			aside.current?.style.setProperty("--read", String(start + (end - start) * along));

			const pull = Math.min(1, Math.max(-0.5, (window.scrollY - last) / 80));
			last = window.scrollY;
			aside.current?.style.setProperty("--pull", String(pull));
			clearTimeout(settle);
			settle = setTimeout(() => aside.current?.style.setProperty("--pull", "0"), 90);

			setCurrent(
				Math.max(
					0,
					places.slice(0, -1).filter(place => share >= place - 0.01).length - 1
				)
			);
		};
		const measure = () => {
			const longest = document.documentElement.scrollHeight - window.innerHeight;

			const tops = SECTIONS.map(([id], index) => {
				const element = document.getElementById(id);
				if (index === 0) return 0;
				if (!element || longest <= 0) return 1;

				// A link to a section stops short of it by both of these.
				const gap =
					parseFloat(getComputedStyle(element).scrollMarginTop) +
					parseFloat(getComputedStyle(document.documentElement).scrollPaddingTop);
				const top = element.getBoundingClientRect().top + window.scrollY - gap;
				return Math.min(1, top / longest);
			});
			places = [...tops, 1];
			read();
		};

		// On a refresh partway down, the paint runs to its place instead of jumping there.
		const paint = aside.current?.querySelector(".ruler-paint");
		const before = paint && getComputedStyle(paint).transform;
		measure();
		if (paint && before && !window.matchMedia("(prefers-reduced-motion: reduce)").matches)
			paint.animate([{ transform: before }, {}], {
				duration: 700,
				easing: "cubic-bezier(0.3, 0.1, 0.25, 1)"
			});

		const observer = new ResizeObserver(measure);
		observer.observe(document.body);
		window.addEventListener("resize", measure);
		window.addEventListener("scroll", read, { passive: true });

		return () => {
			clearTimeout(settle);
			observer.disconnect();
			window.removeEventListener("resize", measure);
			window.removeEventListener("scroll", read);
		};
	}, []);

	return (
		<aside ref={aside} className="ruler">
			<div className="ruler-strip" aria-hidden="true">
				<div className="ruler-paint">
					<svg viewBox="0 0 44 34" fill="var(--paint)">
						<path d="M0 0H44V9C44 15 38 15 38 9.5C38 6 33 6 33 10V26C33 33 24 33 24 26V11C24 7 19 7 19 11V16C19 21 12 21 12 16V9C12 5 7 5 7 9C7 14 0 14 0 9Z" />
					</svg>
				</div>
				<div className="ruler-ticks" />
			</div>
			<nav aria-label="On this page">
				{SECTIONS.map(([id, name], index) => (
					<a
						key={id}
						href={`#${id}`}
						onClick={glide}
						className="ruler-mark"
						style={{ "--place": MARKS[index] } as CSSProperties}
						aria-current={index === current ? "location" : undefined}
					>
						{name}
					</a>
				))}
			</nav>
		</aside>
	);
}

/**
 * The limits as strokes: painted as far as the free plan goes, hatched as far as Paintbrush does.
 */
function Room() {
	return (
		<div className="panel scene p-5 sm:p-8">
			<p
				className="mb-6 flex flex-wrap gap-x-7 gap-y-2 text-[16px] font-semibold"
				aria-hidden="true"
			>
				<span className="flex items-center gap-2.5">
					<span className="h-4 w-7 bg-[color:var(--paint)]" />
					Swatch, free
				</span>
				<span className="flex items-center gap-2.5">
					<span className="hatched h-4 w-7" />
					Paintbrush
				</span>
			</p>
			<dl className="grid gap-5">
				{LIMITS.map(({ label, values: [swatch = "", paintbrush = ""] }, index) => (
					<div key={label}>
						<dt className="text-[17px] font-semibold">{label}</dt>
						<dd className="sr-only">
							{swatch} on Swatch, {paintbrush} on Paintbrush
						</dd>
						<dd
							className="hatched mt-2 flex items-center justify-between text-[16px] font-semibold"
							aria-hidden="true"
						>
							<Dab
								rolls
								className="px-3.5 py-1.5"
								style={{
									...at(200 + index * 130),
									width: `${(parseFloat(swatch) / parseFloat(paintbrush)) * 100}%`
								}}
							>
								{swatch}
							</Dab>
							<span className="mr-1.5 bg-[color:var(--paper)] px-2">
								{paintbrush}
							</span>
						</dd>
					</div>
				))}
			</dl>
		</div>
	);
}

/**
 * The home page.
 */
function HomePage() {
	const links = rootRoute.useLoaderData();
	useScenes();
	const [color, setColor] = useState<Paint>("blurple");
	const [theme, setTheme] = useState<"dark" | "light">("dark");
	const invite = links.invite ?? links.dashboard;

	/** Changes how the page looks, rolled on from the top. */
	const change = (update: () => void) => {
		if (!document.startViewTransition) return update();
		document.startViewTransition(() => flushSync(update));
	};
	const repaint = () =>
		change(() => setColor(now => PAINTS[(PAINTS.indexOf(now) + 1) % PAINTS.length]!));
	const switchTheme = () => change(() => setTheme(now => (now === "dark" ? "light" : "dark")));

	const heading =
		"text-[34px] leading-[1.1] font-extrabold tracking-[-0.035em] text-balance sm:text-[42px]";
	const body = "text-[18px] leading-[1.6] text-[color:var(--pencil)]";

	return (
		<div className="sheet" data-paint={color} data-theme={theme}>
			<header className="sheet-top">
				<Logo size={46} />
				<b className="text-[22px] tracking-[-0.03em]">Repaint</b>
				<Link to="/docs" className="ink-link ml-auto py-3 font-semibold">
					Docs
				</Link>
			</header>

			<Ruler />

			<main className="sheet-body overflow-x-clip">
				<div className="mx-auto grid max-w-[1320px] gap-x-14 px-5 sm:px-10 xl:grid-cols-[minmax(0,1fr)_minmax(0,400px)] xl:px-14">
					<div className="isolate min-w-0">
						<section id="home" className="pt-12 sm:pt-20">
							<h1 className="text-[min(10.6vw,54px)] leading-[1.14] font-extrabold tracking-[-0.05em] sm:text-[68px] xl:text-[60px] 2xl:text-[68px]">
								<span className="written">Servers get messy.</span>
								<br />
								<Dab
									rolls
									className="-ml-3 inline-block px-3 pt-0.5 pb-2.5 sm:-ml-4 sm:px-4"
									style={{ "--at": "750ms" } as CSSProperties}
								>
									Repaint yours.
								</Dab>
							</h1>
							<p className="arrives mt-7 max-w-[560px] text-[20px] leading-[1.55] text-[color:var(--pencil)]">
								A moderation bot for Discord that reads words people
								disguise and spots banned members on new accounts.
							</p>
							<div className="arrives mt-8 flex flex-wrap gap-3">
								<a href={invite} className="act act-solid">
									Invite
								</a>
								<a href={links.dashboard} className="act">
									Open Dashboard
								</a>
							</div>
							<dl className="panel drafted mt-16 grid sm:grid-cols-2">
								{PROMISES.map(([title, text], index) => (
									<div
										key={title}
										className={`border-[color:var(--rule)] p-6 ${index > 0 ? "max-sm:border-t" : ""} ${index > 1 ? "sm:border-t" : ""} ${index % 2 ? "sm:border-l" : ""}`}
									>
										<dt className="text-[19px] font-bold tracking-[-0.015em]">
											{title}
										</dt>
										<dd className="mt-1.5 text-[16.5px] leading-[1.5] text-[color:var(--pencil)]">
											{text}
										</dd>
									</div>
								))}
							</dl>
						</section>

						<section id="disguises" className="scroll-mt-20 pt-24">
							<h2 className={heading}>They'll spell it every way but right</h2>
							<p className={`mt-3 mb-7 max-w-[600px] ${body}`}>
								“Free nitro” only has to be on your{" "}
								<Link
									to="/docs/$"
									params={{ _splat: "guides/block-scams-and-spam" }}
									className="ink-link"
								>
									word list
								</Link>{" "}
								once. Turn on the matching options, and that one entry
								catches all of these.
							</p>
							<Disguises />
						</section>
					</div>

					<div className="sticky top-(--drawing-top) mt-(--drawing-top) hidden self-start xl:block">
						<Blueprint />
					</div>
				</div>

				<div className="isolate mx-auto max-w-[1320px] px-5 sm:px-10 xl:px-14">
					<section id="features" className="scroll-mt-20 pt-24">
						<h2 className={heading}>What else is in the bucket</h2>
						<Features />
					</section>

					<section id="plans" className="scroll-mt-20 pt-24 pb-28">
						<div className="grid items-center gap-x-16 gap-y-9 xl:grid-cols-[minmax(0,5fr)_minmax(0,7fr)]">
							<div>
								<h2 className={heading}>
									You get the whole bucket for free
								</h2>
								<p className={`mt-4 max-w-[520px] ${body}`}>
									The free plan, Swatch, has every feature and is enough
									for most servers. Paintbrush only gives you more room,
									for when you run out.
								</p>
								<p className={`mt-4 max-w-[520px] ${body}`}>
									We're not trying to get rich off it. Servers and
									storage cost money every month, and Paintbrush is there
									to help pay that bill.
								</p>
								<Link
									to="/docs/$"
									params={{ _splat: "server/plans" }}
									className="ink-link mt-5 inline-block font-semibold"
								>
									See every limit
								</Link>
							</div>
							<Room />
						</div>
						<p className="mt-12 flex flex-wrap gap-x-6 gap-y-2 text-[16px] text-[color:var(--pencil)]">
							<Link to="/privacy" className="ink-link">
								Privacy
							</Link>
							<Link to="/terms" className="ink-link">
								Terms
							</Link>
							<Mail className="ink-link" />
						</p>
						<p className="mt-4 text-[15px] text-[color:var(--pencil)]">
							Repaint isn't made by, affiliated with or endorsed by Discord.
						</p>
					</section>
				</div>
			</main>

			<Bar navClassName="hidden lg:flex">
				<button onClick={repaint}>Repaint this page</button>
				<button onClick={switchTheme}>
					{theme === "dark" ? "Light mode" : "Dark mode"}
				</button>
				<div role="group" aria-label="Paint" className="ml-auto hidden h-full lg:flex">
					{PAINTS.map(name => (
						<button
							key={name}
							className="swatch"
							data-swatch={name}
							aria-label={name}
							title={name}
							aria-pressed={name === color}
							onClick={() => name !== color && change(() => setColor(name))}
						/>
					))}
				</div>
			</Bar>
		</div>
	);
}
