import type { CSSProperties } from "react";
import {
	Bell,
	Flag,
	Gauge,
	Gavel,
	Lock,
	MousePointerClick,
	ScrollText,
	SquareTerminal,
	Trash2,
	type LucideIcon
} from "lucide-react";

/** The rest of what Repaint does, each with its icon and a line on it. */
const TOOLS: readonly {
	readonly icon: LucideIcon;
	readonly name: string;
	readonly body: string;
}[] = [
	{
		icon: Trash2,
		name: "Purges",
		body: "Clear a raid's messages in one go, with a transcript kept as evidence."
	},
	{
		icon: MousePointerClick,
		name: "Quick actions",
		body: "React to a message to mute or purge, without typing a command."
	},
	{
		icon: Flag,
		name: "Message reports",
		body: "Members report a message, and your mods get it with the context."
	},
	{
		icon: Gavel,
		name: "Ban requests",
		body: "Helpers ask, senior mods approve or deny, and it's all on record."
	},
	{
		icon: Lock,
		name: "Lockdowns",
		body: "Lock one channel or the whole server for a while, and unlock on time."
	},
	{
		icon: Gauge,
		name: "Adaptive slowmode",
		body: "Turns slowmode up when a channel gets busy, and back down after."
	},
	{
		icon: Bell,
		name: "Highlights",
		body: "Members get a DM when a word they care about comes up."
	},
	{
		icon: SquareTerminal,
		name: "Custom commands",
		body: "Your own commands with prompts, replies and variables."
	},
	{
		icon: ScrollText,
		name: "Audit log",
		body: "Every settings change and moderation action, with who did it."
	}
];

/** The paint colours the toolkit's icons take in turn. */
const SWATCHES = ["#5865f2", "#2ed3b7", "#f47b67", "#f5c264", "#a5adf8"];

/**
 * Everything else Repaint does, as a quiet grid, each tool's icon on a dab of paint.
 */
export function More() {
	return (
		<section className="mx-auto max-w-[1320px] px-6 py-28">
			<div className="rise max-w-[640px]">
				<h2 className="text-[40px] leading-[1.02] font-extrabold tracking-[-0.045em] text-balance sm:text-[60px]">
					Every brush in the box
				</h2>
				<p className="mt-5 text-[18px] leading-[1.6] text-muted-foreground">
					The everyday tools, from purges to custom commands, all logged the same
					way.
				</p>
			</div>
			<ul className="mt-14 grid gap-x-12 gap-y-10 sm:grid-cols-2 lg:grid-cols-3">
				{TOOLS.map((tool, index) => (
					<li
						key={tool.name}
						className="rise flex gap-4"
						style={{ "--rise-delay": `${(index % 3) * 70}ms` } as CSSProperties}
					>
						<span
							className="grid size-11 shrink-0 place-items-center rounded-[14px] text-[#15191e]"
							style={{ background: SWATCHES[index % SWATCHES.length] }}
						>
							<tool.icon aria-hidden="true" className="size-[22px]" />
						</span>
						<div>
							<h3 className="text-lg font-semibold tracking-[-0.01em]">
								{tool.name}
							</h3>
							<p className="mt-1 text-[15.5px] leading-[1.55] text-muted-foreground">
								{tool.body}
							</p>
						</div>
					</li>
				))}
			</ul>
		</section>
	);
}
