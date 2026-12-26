import { isCommandEnabled } from "@repaint/config/commands";
import { Link, getRouteApi } from "@tanstack/react-router";
import { punishmentCommands } from "@/lib/Commands";
import { LOG_SECTIONS, type CategorySettings, type LogCategory } from "@/lib/Logging";
import { findPage } from "@/lib/Pages";
import type { Workspace } from "@/lib/Types";
import { cn } from "@/lib/Utils";

const signedIn = getRouteApi("/_app");
const server = getRouteApi("/_app/$guildId");

const LIST = new Intl.ListFormat("en");

function count(amount: number, noun: string): string {
	return `${amount} ${noun}${amount === 1 ? "" : "s"}`;
}

/**
 * The drawing's labels, left and right of the bucket by turns. Each names what its page has set up in
 * this server, and is painted when that's anything at all; `empty` is what an unpainted one says.
 */
const LABELS: readonly {
	readonly slug: string;
	readonly empty: string;
	readonly parts: (workspace: Workspace) => readonly (string | false)[];
}[] = [
	{
		slug: "automod",
		empty: "Off, nothing is checked yet",
		parts: ({ config }) => {
			const { automod, detection, join_protection: joins, adaptive_slowmode } = config;
			const rules = automod.rules.length + automod.name_rules.length;

			return [
				automod.enabled && rules > 0 && count(rules, "rule"),
				automod.native_rules.length > 0 &&
					count(automod.native_rules.length, "Discord rule"),
				detection.enabled && "AI Auto Moderation",
				(joins.screen_joins || joins.detect_raids) && "Join Protection",
				adaptive_slowmode.groups.length > 0 && "Adaptive Slowmode"
			];
		}
	},
	{
		slug: "moderation",
		empty: "Off, moderators can't use any of it",
		parts: ({ config, commands }) => [
			punishmentCommands(commands).some(({ name }) => isCommandEnabled(name, config)) &&
				"Punishments",
			config.message_reports.enabled && "message reports",
			config.ban_requests.enabled && "ban requests",
			(config.quick_actions.mutes.enabled || config.quick_actions.purges.enabled) &&
				"quick actions",
			config.lockdown.lockdown_channels.length > 0 && "lockdown"
		]
	},
	{
		slug: "logging",
		empty: "Nothing is logged yet",
		parts: ({ config }) => {
			const logging = config.logging as unknown as Record<LogCategory, CategorySettings>;
			const active = LOG_SECTIONS.flatMap(section => section.categories)
				.map(category => logging[category.key].webhooks)
				.filter(webhooks => webhooks.length);
			const channels = new Set(active.flat().map(webhook => webhook.channel_id)).size;

			return [
				active.length > 0 &&
					`${active.length} ${active.length === 1 ? "kind" : "kinds"} of activity in ${count(channels, "channel")}`
			];
		}
	},
	{
		slug: "highlights",
		empty: "Off, members can't follow words yet",
		parts: ({ config }) => [
			config.highlights.enabled &&
				`Members can follow up to ${count(config.highlights.max_patterns, "word")}`
		]
	},
	{
		slug: "commands",
		empty: "Just the built-in ones, as they came",
		parts: ({ config }) => {
			const changed = Object.keys(config.commands.overrides).length;

			return [
				config.commands.custom.length > 0 &&
					count(config.commands.custom.length, "custom command"),
				changed > 0 && `${count(changed, "built-in command")} changed`
			];
		}
	},
	{
		slug: "responses",
		empty: "All in our words, none in yours",
		parts: ({ config }) => [
			config.responses.overrides.length > 0 &&
				`${count(config.responses.overrides.length, "message")} rewritten`
		]
	}
];

/**
 * Where each row of labels' rule sits in the drawing, in pixels, and the point on the bucket its
 * line runs to, from the drawing's left edge. The right side mirrors it.
 */
const LINES = [
	{ rule: 140, x: 103, y: 157 },
	{ rule: 290, x: 86, y: 262 },
	{ rule: 440, x: 80, y: 394 }
] as const;

/**
 * The logo's drawing, large, with paint standing as high as the share of the setup that's on.
 */
function Bucket({ level }: { readonly level: number }) {
	return (
		<svg
			viewBox="16 8 68 83"
			fill="none"
			aria-hidden="true"
			className="h-full w-auto [&_*]:[vector-effect:non-scaling-stroke]"
		>
			<clipPath id="bucket-body">
				<path d="M74.36 76.04V42.44H74.36V43.49A2.31 2.31 0 0 1 69.74 43.49V42.44H67.64V47.06A2.94 2.94 0 0 1 61.76 47.06V42.44H57.56V60.71A3.57 3.57 0 0 1 50.42 60.71V42.44H46.22V52.1A2.94 2.94 0 0 1 40.34 52.1V42.44H35.3V67.85A3.15 3.15 0 0 1 29 67.85V42.44H25.64V76.04Z" />
			</clipPath>
			<g clipPath="url(#bucket-body)">
				<path
					d="M25 44.7L28.7 41M25 48.9L32.9 41M25 53.1L37.1 41M25 57.3L41.3 41M25 61.5L45.5 41M25 65.7L49.7 41M25 69.9L53.9 41M25 74.1L58.1 41M26.3 77L62.3 41M30.5 77L66.5 41M34.7 77L70.7 41M38.9 77L74.9 41M43.1 77L75 45.1M47.3 77L75 49.3M51.5 77L75 53.5M55.7 77L75 57.7M59.9 77L75 61.9M64.1 77L75 66.1M68.3 77L75 70.3"
					className="stroke-paint/70"
					strokeWidth="1.5"
				/>
				<rect
					x="25"
					y={76.04 - 33.6 * level}
					width="50"
					height={33.6 * level}
					className="origin-bottom fill-paint [animation:paint-rise_900ms_var(--ease-out-quint)_150ms_backwards] [transform-box:fill-box] motion-reduce:[animation:none]"
				/>
			</g>
			<path
				d="M50 8.5V13M50 85.5V90.5M16 39.1H20M80 39.1H84M16 79.4H20M80 79.4H84"
				className="stroke-lilac"
				strokeWidth="1.5"
			/>
			<g stroke="#e2e6fc" strokeWidth="2.25">
				<path d="M23.86 35.72A26.52 24.84 0 0 1 42.44 16.11M76.14 35.72A26.52 24.84 0 0 0 57.56 16.11M30 35.72A20.52 18.84 0 0 1 43.1 22.18M70 35.72A20.52 18.84 0 0 0 56.9 22.18" />
				<rect x="42.44" y="15" width="15.12" height="7.4" rx="1.7" />
				<path d="M25.64 42.44V76.04M74.36 42.44V76.04" />
				<path d="M23.94 35.72H76.06A2.5 2.5 0 0 1 78.56 38.22V39.94A2.5 2.5 0 0 1 76.06 42.44H74.36V43.49A2.31 2.31 0 0 1 69.74 43.49V42.44H67.64V47.06A2.94 2.94 0 0 1 61.76 47.06V42.44H57.56V60.71A3.57 3.57 0 0 1 50.42 60.71V42.44H46.22V52.1A2.94 2.94 0 0 1 40.34 52.1V42.44H35.3V67.85A3.15 3.15 0 0 1 29 67.85V42.44H23.94A2.5 2.5 0 0 1 21.44 39.94V38.22A2.5 2.5 0 0 1 23.94 35.72Z" />
				<rect x="21.44" y="76.04" width="57.12" height="6.72" rx="2.5" />
			</g>
		</svg>
	);
}

/**
 * A server's home: a welcome, and an annotated drawing of its setup. Each label's line runs to the
 * bucket, solid when its page has something on and dashed when it doesn't, and the bucket fills to
 * match. Narrow screens put the labels under the bucket, without the lines.
 */
export function ServerHomePage() {
	const { user } = signedIn.useLoaderData();
	const workspace = server.useLoaderData();
	const current = workspace.server;
	const labels = LABELS.map(label => ({
		...label,
		page: findPage(label.slug)!,
		on: label.parts(workspace).filter(part => part !== false)
	}));
	const painted = labels.filter(label => label.on.length).length;

	return (
		<div>
			<h1 className="text-[44px] leading-tight font-bold tracking-[-0.03em]">
				Welcome <span className="text-lilac">{user.displayName}</span>,
			</h1>
			<p className="mt-1 text-[22px] text-muted-foreground">
				what are we painting in {current.name} today?
			</p>

			<div className="mt-8 xl:relative xl:mt-4 xl:h-[500px]">
				<div className="grid justify-items-center xl:absolute xl:inset-0">
					<div className="h-[380px] max-xl:h-[230px] xl:mt-[65px]">
						<Bucket level={painted / labels.length} />
					</div>
					<p className="mt-3 text-base text-muted-foreground xl:absolute xl:top-[455px] xl:mt-0">
						{painted} of {labels.length} painted
					</p>
				</div>

				<nav
					aria-label="Your setup"
					className="grid gap-x-8 max-xl:mt-6 max-xl:gap-y-2 md:grid-cols-2 xl:grid-cols-[minmax(0,1fr)_minmax(0,1fr)] xl:grid-rows-[140px_150px_150px] xl:gap-x-[380px]"
				>
					{labels.map(({ slug, page, on, empty }, index) => {
						const line = LINES[Math.floor(index / 2)]!;
						const way = index % 2 ? -1 : 1;
						const rise = line.y - line.rule;

						return (
							<Link
								key={slug}
								to="/$guildId/$page"
								params={{ guildId: current.id, page: slug }}
								resetScroll={false}
								className={cn(
									"group relative flex flex-col justify-end border-b-2 pt-4 pb-3 transition-colors duration-150 hover:border-lilac",
									on.length
										? "border-paint"
										: "border-dashed border-line"
								)}
							>
								<span className="flex items-center gap-2.5 text-[20px] font-semibold tracking-[-0.01em] transition-colors duration-150 group-hover:text-lilac">
									<page.icon
										aria-hidden="true"
										className="size-5 shrink-0"
									/>
									{page.title}
								</span>
								<span
									className={cn(
										"mt-1 text-base",
										!on.length && "text-muted-foreground"
									)}
								>
									{on.length
										? LIST.format(on).replace(/^./, first =>
												first.toUpperCase()
											)
										: empty}
								</span>
								<svg
									aria-hidden="true"
									width="1"
									height="1"
									className={cn(
										"pointer-events-none absolute -bottom-0.5 z-10 overflow-visible transition-colors duration-150 group-hover:text-lilac max-xl:hidden",
										way > 0 ? "left-full" : "right-full -scale-x-100",
										on.length ? "text-paint" : "text-line"
									)}
								>
									<path
										d={`M0 0H28L${line.x} ${rise}`}
										fill="none"
										stroke="currentColor"
										strokeWidth="2"
										strokeDasharray={on.length ? undefined : "4 4"}
									/>
									<circle
										cx={line.x}
										cy={rise}
										r="4.5"
										className={
											on.length ? "fill-lilac" : "fill-background"
										}
										stroke="currentColor"
										strokeWidth="2"
									/>
								</svg>
							</Link>
						);
					})}
				</nav>
			</div>
		</div>
	);
}
