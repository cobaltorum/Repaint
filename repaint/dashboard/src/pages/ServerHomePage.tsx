import { TIERS } from "@repaint/config/tiers";
import { Link, getRouteApi } from "@tanstack/react-router";
import { dripEdge, type Drip } from "@/components/Paint";
import type { Workspace } from "@/lib/Types";
import { findPage } from "@/lib/Pages";
import { cn } from "@/lib/Utils";

const signedIn = getRouteApi("/_app");
const server = getRouteApi("/_app/$guildId");

/**
 * The width the chips' drips are drawn at; they scale with the chip.
 */
const EDGE_WIDTH = 600;

/**
 * The ways a chip's paint can run, so neighbouring chips don't drip alike: the drips, and how far
 * down each dip between them sits.
 */
const EDGES: readonly {
	readonly drips: readonly Drip[];
	readonly valleys: readonly number[];
	readonly path: string;
}[] = (
	[
		{
			drips: [
				{ x: 42, radius: 9, end: 52 },
				{ x: 118, radius: 6, end: 28 },
				{ x: 200, radius: 11, end: 82, droplet: true },
				{ x: 266, radius: 7, end: 34 }
			],
			valleys: [10, 13, 8, 12, 9]
		},
		{
			drips: [
				{ x: 58, radius: 10, end: 70 },
				{ x: 148, radius: 6, end: 30 },
				{ x: 232, radius: 9, end: 48 }
			],
			valleys: [9, 12, 10, 13]
		},
		{
			drips: [
				{ x: 30, radius: 6, end: 30 },
				{ x: 96, radius: 11, end: 80, droplet: true },
				{ x: 182, radius: 8, end: 42 },
				{ x: 252, radius: 9, end: 60 }
			],
			valleys: [11, 8, 13, 9, 12]
		}
	] satisfies { drips: Drip[]; valleys: number[] }[]
).map(edge => {
	// Each pattern is drawn for half a chip and runs twice across it, the second time without
	// droplets, so the drips stay their size on a wide chip.
	const drips = [
		...edge.drips,
		...edge.drips.map(drip => ({ ...drip, x: drip.x + EDGE_WIDTH / 2, droplet: false }))
	];
	const valleys = [...edge.valleys, ...edge.valleys.slice(1)];

	return { drips, valleys, path: dripEdge(EDGE_WIDTH, drips, valleys) };
});

/**
 * The chips, in the order of a paint card: from deep blurple through lilac and mist to the cyan
 * of the background's paint. Each says what its page holds in this server where that's known.
 */
const CHIPS: readonly {
	readonly slug: string;
	/** The chip's paint. */
	readonly color: string;
	/** Whether the paint is light enough to need a dark icon. */
	readonly isLight: boolean;
	readonly line: (workspace: Workspace) => string;
}[] = [
	{
		slug: "general",
		color: "#4752c4",
		isLight: false,
		line: ({ config }) => {
			const count = config.dashboard.users.length + config.dashboard.roles.length;

			return count
				? `${count} ${count === 1 ? "member or role has" : "members and roles have"} access to the workshop`
				: "Only server managers have access to the workshop";
		}
	},
	{
		slug: "automod",
		color: "#5865f2",
		isLight: false,
		line: ({ config }) => {
			const count = config.automod.rules.length + config.automod.name_rules.length;

			return count
				? `${count} ${count === 1 ? "layer" : "layers"} of protection`
				: "The canvas is still bare...";
		}
	},
	{
		slug: "moderation",
		color: "#7c86f5",
		isLight: false,
		line: () => "Keeping the canvas clean"
	},
	{
		slug: "commands",
		color: "#a5adf8",
		isLight: true,
		line: () => "Built-in tools and your own creations"
	},
	{
		slug: "responses",
		color: "#c5c9fb",
		isLight: true,
		line: () => "Everything Repaint says, in your words"
	},
	{
		slug: "highlights",
		color: "#a8f7ef",
		isLight: true,
		line: ({ config }) =>
			config.highlights.enabled
				? "Words worth putting in the spotlight"
				: "Off: members can't highlight words yet"
	},
	{
		slug: "logging",
		color: "#5ff9ea",
		isLight: true,
		line: () => "Every change, stroke, and action"
	},
	{
		slug: "plan",
		color: "#00ffea",
		isLight: true,
		line: ({ tier }) => {
			const { id, name } = TIERS.find(entry => entry.id === tier) ?? TIERS[0];

			return id === TIERS[0].id ? `${name}, the free plan` : `${name} plan`;
		}
	}
];

/**
 * A server's home: a welcome, and a paint card of its pages. Each chip is a page, painted in the next
 * shade along, its paint running down in drips that run a little further when you point at it.
 */
export function ServerHomePage() {
	const { user } = signedIn.useLoaderData();
	const workspace = server.useLoaderData();
	const current = workspace.server;

	return (
		<div>
			<h1 className="text-[44px] leading-tight font-bold tracking-[-0.03em]">
				Welcome <span className="text-lilac">{user.displayName}</span>,
			</h1>
			<p className="mt-1 text-[22px] text-muted-foreground">
				what are we painting in {current.name} today?
			</p>

			<nav aria-label="Pages" className="mt-8 grid grid-cols-2 gap-2 max-md:grid-cols-1">
				{CHIPS.map((chip, index) => {
					const page = findPage(chip.slug);
					const edge = EDGES[index % EDGES.length]!;

					if (!page) return null;

					return (
						<Link
							key={chip.slug}
							to="/$guildId/$page"
							params={{ guildId: current.id, page: chip.slug }}
							resetScroll={false}
							className="group flex flex-col overflow-hidden rounded-[10px] bg-card [clip-path:inset(0_round_10px)] focus-visible:-outline-offset-2 transition-[translate,background-color] duration-200 ease-out-quint hover:-translate-y-0.5 hover:bg-secondary"
						>
							<span
								className="flex h-28 items-end px-5 pb-3"
								style={{ backgroundColor: chip.color }}
							>
								<page.icon
									aria-hidden="true"
									className={cn(
										"size-8",
										chip.isLight ? "text-background" : "text-white"
									)}
								/>
							</span>
							{/* The band's paint running down, with a darker rim under its edge. */}
							<svg
								aria-hidden="true"
								viewBox={`0 0 ${EDGE_WIDTH} 112`}
								className="-mt-px block h-auto w-full origin-top transition-transform duration-500 ease-out-quint group-hover:scale-y-[1.15]"
							>
								<g
									style={{
										fill: `color-mix(in oklab, ${chip.color} 70%, black)`
									}}
								>
									<path d={edge.path} transform="translate(0 3)" />
									{edge.drips
										.filter(drip => drip.droplet)
										.map(drip => (
											<circle
												key={drip.x}
												cx={drip.x}
												cy={drip.end + drip.radius * 1.6 + 3}
												r={drip.radius * 0.6}
											/>
										))}
								</g>
								<g style={{ fill: chip.color }}>
									<path d={edge.path} />
									{edge.drips
										.filter(drip => drip.droplet)
										.map(drip => (
											<circle
												key={drip.x}
												cx={drip.x}
												cy={drip.end + drip.radius * 1.6}
												r={drip.radius * 0.6}
											/>
										))}
								</g>
							</svg>
							<span className="grid gap-1 px-5 pt-1 pb-6">
								<span className="text-[21px] font-semibold tracking-[-0.01em]">
									{page.title}
								</span>
								<span className="text-base text-muted-foreground">
									{chip.line(workspace)}
								</span>
							</span>
						</Link>
					);
				})}
			</nav>
		</div>
	);
}
