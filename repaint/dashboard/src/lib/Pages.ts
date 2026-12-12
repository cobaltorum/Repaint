import {
	Bell,
	BookText,
	HardDrive,
	Settings,
	Shield,
	ShieldAlert,
	SquareTerminal,
	TriangleAlert,
	MessageSquareText,
	type LucideIcon
} from "lucide-react";

/**
 * A settings page in the sidebar. Each has its own hand-written component; nothing is generated
 * from the config schema.
 */
export interface SettingsPage {
	/** The page's address under the server. */
	readonly slug: string;
	readonly title: string;
	readonly icon: LucideIcon;
	readonly description: string;
}

/**
 * The sidebar's groups, in order, as the current dashboard has them.
 */
export const PAGE_GROUPS: readonly {
	/** The group's label, or null for the first group, which has none. */
	readonly label: string | null;
	readonly pages: readonly SettingsPage[];
}[] = [
	{
		label: null,
		pages: [
			{
				slug: "general",
				title: "General settings",
				icon: Settings,
				description:
					"Choose who can open this dashboard and change your server's settings."
			},
			{
				slug: "plan",
				title: "Plan & storage",
				icon: HardDrive,
				description: "Your server's plan, and how much each store holds on it."
			},
			{
				slug: "commands",
				title: "Commands",
				icon: SquareTerminal,
				description:
					"Set prefixes, adjust how each command behaves, and build your own."
			},
			{
				slug: "responses",
				title: "Responses",
				icon: MessageSquareText,
				description:
					"Rewrite any message Repaint sends, with embeds, components, and variables."
			},
			{
				slug: "errors",
				title: "Error log",
				icon: TriangleAlert,
				description:
					"Actions Repaint couldn't complete in your server, and how to fix them."
			}
		]
	},
	{
		label: "Modules",
		pages: [
			{
				slug: "automod",
				title: "Auto Moderation",
				icon: ShieldAlert,
				description:
					"Have Repaint check messages for unwanted content and act on what it finds."
			},
			{
				slug: "moderation",
				title: "Moderation",
				icon: Shield,
				description:
					"Review reports and ban requests, set up punishments, and give moderators quick tools."
			},
			{
				slug: "highlights",
				title: "Highlights",
				icon: Bell,
				description:
					"Members get a message when someone says a word or pattern they follow."
			},
			{
				slug: "logging",
				title: "Logging",
				icon: BookText,
				description: "Record server activity in the channels you choose."
			}
		]
	}
];

/**
 * Finds a page by its address.
 *
 * @param slug The page's address.
 * @returns The page, or undefined.
 */
export function findPage(slug: string): SettingsPage | undefined {
	return PAGE_GROUPS.flatMap(group => group.pages).find(page => page.slug === slug);
}

/**
 * Each page's subpages, by the first part of their address. A subpage that takes a name after
 * it, such as a custom command's editor, says so.
 */
const SUBPAGES: Readonly<Record<string, Readonly<Record<string, { readonly named: boolean }>>>> = {
	commands: { "built-in": { named: false }, custom: { named: true } },
	moderation: {
		punishments: { named: false },
		reports: { named: false },
		bans: { named: false },
		quick: { named: false },
		lockdown: { named: false }
	},
	automod: {
		native: { named: false },
		advanced: { named: false },
		// Its own subpages, such as ai/flows, take the name's place.
		ai: { named: true },
		plugins: { named: false },
		"join-protection": { named: false },
		slowmode: { named: false },
		dictionaries: { named: false }
	}
};

/**
 * Whether a page has a subpage at this address.
 *
 * @param page The page's address.
 * @param path The parts of the address after the page, such as ["custom", "softban"].
 * @returns Whether the subpage exists. A named one's name isn't checked; its page does that.
 */
export function isSubpage(page: string, path: readonly string[]): boolean {
	const subpage = SUBPAGES[page]?.[path[0] ?? ""];

	return (
		subpage !== undefined &&
		(path.length === 1 || (subpage.named && path.length === 2 && !!path[1]))
	);
}
