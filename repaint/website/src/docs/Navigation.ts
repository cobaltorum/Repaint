/**
 * A guide in the docs.
 */
export interface DocsPage {
	/** Its address under `/docs/`, and its file under `pages/`. */
	readonly slug: string;
	readonly title: string;
	/** What it covers, shown under its title, in search and when its link is shared. */
	readonly description: string;
	/** Other words people search for it by. */
	readonly keywords?: string;
}

/**
 * A group of guides in the sidebar.
 */
export interface DocsSection {
	readonly title: string;
	readonly pages: readonly DocsPage[];
}

/**
 * Every guide, in reading order. Adding one takes an entry here and a file at `pages/<slug>.mdx`.
 */
export const SECTIONS: readonly DocsSection[] = [
	{
		title: "Get started",
		pages: [
			{
				slug: "start/add-repaint",
				title: "Add Repaint to your server",
				description: "Three steps, three minutes, and one friend to warn.",
				keywords: "invite install setup role position"
			},
			{
				slug: "start/first-setup",
				title: "Recommended setup",
				description:
					"The five things most servers want, done before your coffee gets cold.",
				keywords: "quickstart getting started recommended beginner"
			},
			{
				slug: "start/permissions",
				title: "Permissions",
				description:
					"Who can swing the hammer, who's safe from it, and who gets the keys.",
				keywords: "permissions roles access hierarchy admin moderator immune"
			},
			{
				slug: "start/dashboard",
				title: "Use the dashboard",
				description: "Find a setting, save it, and see who did what.",
				keywords: "save search settings audit"
			}
		]
	},
	{
		title: "Common tasks",
		pages: [
			{
				slug: "guides/stop-a-raid",
				title: "Stop a raid",
				description: "What to do right now, and how to make the next one a flop.",
				keywords: "raid attack join flood emergency lockdown mass ban"
			},
			{
				slug: "guides/block-scams-and-spam",
				title: "Block scams and spam",
				description:
					"Four rules against scam links, invites, mass pings, and floods. No, the nitro isn't free.",
				keywords: "nitro scam links invite phishing filter words advertising"
			},
			{
				slug: "guides/reasons-and-proof",
				title: "Require reasons and save proof",
				description: 'So "why was I banned?" has an answer six months later.',
				keywords: "enforce reason evidence accountability"
			},
			{
				slug: "guides/repeat-offenders",
				title: "Punish repeat offenders automatically",
				description: "Three strikes, and Repaint does the math.",
				keywords: "strikes thresholds warn limit auto ban escalation three strikes"
			},
			{
				slug: "guides/new-moderators",
				title: "Set up trial moderators",
				description: "Let them warn and mute, and ask before they ban.",
				keywords: "trial helper junior staff ban request"
			},
			{
				slug: "guides/appeals",
				title: "Handle an appeal",
				description: "Find out what happened, then shorten, lift, or undo it.",
				keywords: "unban appeal undo mistake remove infraction"
			}
		]
	},
	{
		title: "Moderation",
		pages: [
			{
				slug: "moderation/punishments",
				title: "Warn, mute, kick, and ban",
				description:
					"The four punishments, the fast ways to give them, and how to take them back.",
				keywords: "timeout silence punish commands duration defaults"
			},
			{
				slug: "moderation/infractions",
				title: "Infractions and notes",
				description: "Everyone's permanent record, and how to edit it.",
				keywords: "history cases list inspect delete clear edit notes"
			},
			{
				slug: "moderation/evidence",
				title: "Evidence",
				description: "Attach the proof while it still exists.",
				keywords: "proof screenshot attachment image upload files media"
			},
			{
				slug: "moderation/escalation",
				title: "Escalation and extra steps",
				description:
					"What happens by itself when infractions pile up, or right after a punishment.",
				keywords: "thresholds strikes automatic roles after ban actions"
			},
			{
				slug: "moderation/reports",
				title: "Message reports",
				description: "Let your members be your eyes, and your moderators be the judge.",
				keywords: "report message flag review blacklist"
			},
			{
				slug: "moderation/ban-requests",
				title: "Ban requests",
				description: "One moderator asks, another decides.",
				keywords: "request ban approval review"
			},
			{
				slug: "moderation/quick-actions",
				title: "Quick actions",
				description: "Mute someone, or delete messages, with a single reaction.",
				keywords: "reaction emoji quick mute purge"
			},
			{
				slug: "moderation/lockdown",
				title: "Locks and lockdown",
				description: "Close one channel, or all of them, until things calm down.",
				keywords: "lock unlock lockdown channel freeze raid"
			},
			{
				slug: "moderation/messages",
				title: "Purge, search, and slowmode",
				description:
					"Make messages disappear, dig up old ones, and slow everyone down.",
				keywords: "purge clear delete messages bulk search transcript slowmode"
			},
			{
				slug: "moderation/dashboard",
				title: "The moderation dashboard",
				description: "Where your moderators work through the queue and look people up.",
				keywords: "queue cases members statistics live audit log export"
			}
		]
	},
	{
		title: "Auto Moderation",
		pages: [
			{
				slug: "automod/overview",
				title: "Choose an Auto Moderation tool",
				description: "Seven tools, and which one solves your problem.",
				keywords: "automod overview compare"
			},
			{
				slug: "automod/rules",
				title: "Message and name rules",
				description: "Teach Repaint what to look for, and what to do when it finds it.",
				keywords:
					"advanced automod filter words regex links caps mentions spam bypass leetspeak homoglyph nickname dehoist"
			},
			{
				slug: "automod/native",
				title: "Discord's AutoMod",
				description: "Discord blocks the message. Repaint deals with whoever wrote it.",
				keywords: "native discord automod block"
			},
			{
				slug: "automod/join-protection",
				title: "Join protection",
				description: "A bouncer for brand-new accounts.",
				keywords: "screening raid account age avatar quarantine"
			},
			{
				slug: "automod/adaptive-slowmode",
				title: "Adaptive slowmode",
				description: "Slowmode that turns itself on when a channel goes wild.",
				keywords: "automatic slowmode busy channel"
			},
			{
				slug: "automod/dictionaries",
				title: "Dictionaries",
				description: "The lists of words, patterns, and domains your rules look for.",
				keywords: "blocklist blacklist whitelist allowlist word list regex"
			}
		]
	},
	{
		title: "AI Auto Moderation",
		pages: [
			{
				slug: "ai/overview",
				title: "How AI Auto Moderation works",
				description: "Four words to know, one demo to play with, and how to set it up.",
				keywords: "detection artificial intelligence machine learning score threshold"
			},
			{
				slug: "ai/content-scanning",
				title: "Content scanning",
				description:
					"AI that reads messages, images, and videos, and gets the context.",
				keywords:
					"jev openai moderation scan images nsfw sampling context filter bypass"
			},
			{
				slug: "ai/custom-signals",
				title: "Custom signals",
				description: "Tell the AI what to look for, in your own words.",
				keywords: "prompt instructions ai rule category"
			},
			{
				slug: "ai/risk-analysis",
				title: "Risk analysis",
				description:
					"Spot ban evaders, sudden crowds, and arguments about to boil over.",
				keywords: "alt accounts ban evasion young account peak hostile"
			},
			{
				slug: "ai/member-profiles",
				title: "Member profiles",
				description: "AI for names, profile pictures, and statuses.",
				keywords: "avatar username banner status impersonation name history"
			},
			{
				slug: "ai/flows",
				title: "Flows",
				description: "Decide when a case opens, and what happens at each score.",
				keywords: "case level threshold automatic review queue overflow"
			},
			{
				slug: "ai/flow-steps",
				title: "Flow steps and conditions",
				description: "Everything a flow can do, and how to make it think first.",
				keywords: "if switch route escalate ask jev conditions signal.weight"
			},
			{
				slug: "ai/alerts-and-review",
				title: "Alerts and review",
				description: "Where cases land, who answers them, and what each button does.",
				keywords: "reviewer confirm false positive alert channel age restricted"
			}
		]
	},
	{
		title: "Commands",
		pages: [
			{
				slug: "commands/using-commands",
				title: "Use commands",
				description:
					"Slashes, prefixes, durations, flags, and the lazy way with a right-click.",
				keywords: "prefix alias ephemeral duration flags permissions disable command"
			},
			{
				slug: "commands",
				title: "All commands",
				description:
					"Every built-in command, with its usage, arguments, aliases, and permissions.",
				keywords: "command list reference"
			}
		]
	},
	{
		title: "Custom commands",
		pages: [
			{
				slug: "custom-commands/first-command",
				title: "Build your first command",
				description: "Make /hug in ten minutes, without code.",
				keywords: "custom command tutorial builder tag"
			},
			{
				slug: "custom-commands/arguments",
				title: "Arguments",
				description: "The blanks your members fill in.",
				keywords: "options parameters named choice autocomplete default"
			},
			{
				slug: "custom-commands/steps",
				title: "All steps",
				description: "The whole toolbox, for looking things up.",
				keywords: "reply punish role wait schedule limits reference results"
			},
			{
				slug: "custom-commands/prompts-and-loops",
				title: "Prompts, forms, and loops",
				description: "Ask questions, wait for answers, and do things more than once.",
				keywords: "button menu modal form vote poll for each repeat"
			},
			{
				slug: "custom-commands/tables-and-memory",
				title: "Tables and memory",
				description: "Give your commands something to know, and something to remember.",
				keywords: "lookup store counter leaderboard points remember recall"
			},
			{
				slug: "custom-commands/recipes",
				title: "Recipes",
				description:
					"Whole commands to copy: a rules lookup, points, a vote, an application form, and more.",
				keywords: "examples template copy import json"
			}
		]
	},
	{
		title: "Messages",
		pages: [
			{
				slug: "messages/responses",
				title: "Change Repaint's messages",
				description: "Put your own words in our bot's mouth.",
				keywords: "response embed component customize message editor dm"
			},
			{
				slug: "messages/templates",
				title: "Templates",
				description: "Messages that fill in their own blanks.",
				keywords: "variables if else each condition template syntax"
			},
			{
				slug: "messages/expressions",
				title: "Expressions",
				description: "Every operator and function, for math and decisions.",
				keywords: "functions coalesce operators formula math text random"
			},
			{
				slug: "messages/variables",
				title: "Variables",
				description: "Every blank Repaint can fill in, and where.",
				keywords: "placeholder reference list executor target guild"
			}
		]
	},
	{
		title: "Running your server",
		pages: [
			{
				slug: "server/logging",
				title: "Logging",
				description: "Choose what gets written down, and where.",
				keywords: "log channel webhook deleted edited messages joins"
			},
			{
				slug: "server/highlights",
				title: "Highlights",
				description: "Get a DM when someone says a word you care about.",
				keywords: "keyword notify dm ping words"
			},
			{
				slug: "server/plans",
				title: "Plans and limits",
				description:
					"Swatch is free, Paintbrush is roomier. Compare them, and redeem a key.",
				keywords: "swatch paintbrush premium go free price limit tier plan redeem key"
			},
			{
				slug: "server/storage",
				title: "Storage and transcripts",
				description:
					"What Repaint keeps, for how long, and what happens when it's full.",
				keywords: "transcript cache retention cleanup full quota"
			},
			{
				slug: "server/privacy",
				title: "Privacy for server owners",
				description: "What to tell your members, and how to share less of their data.",
				keywords: "gdpr data delete erase ai provider rules"
			},
			{
				slug: "server/troubleshooting",
				title: "Troubleshooting",
				description: "It's probably the role order. If it isn't, look here.",
				keywords: "error bug not working broken missing permissions help fix"
			}
		]
	},
	{
		title: "For developers",
		pages: [
			{
				slug: "plugins/connect",
				title: "Connect an app",
				description: "Let another bot or service tell Repaint what it knows.",
				keywords: "plugin integration api key app"
			},
			{
				slug: "plugins/first-signal",
				title: "Send your first signal",
				description: "From your own code to an open case, in about fifteen minutes.",
				keywords: "plugin tutorial api manifest signals curl javascript"
			},
			{
				slug: "plugins/api",
				title: "Plugin API reference",
				description: "Every endpoint, field, limit, and error.",
				keywords: "rest http endpoints rate limit errors"
			},
			{
				slug: "plugins/webhooks",
				title: "Webhooks",
				description: "Have Repaint tell your app when a case changes.",
				keywords: "webhook signature hmac verify"
			}
		]
	}
];

/**
 * Every guide, in reading order.
 */
export const PAGES: readonly DocsPage[] = SECTIONS.flatMap(section => section.pages);

/**
 * Finds the section a page is in. A command's own page is in the one listing them all.
 *
 * @param slug The page's address under `/docs/`.
 * @returns The section, or undefined for a page that isn't in one.
 */
export function sectionOf(slug: string): DocsSection | undefined {
	return SECTIONS.find(section =>
		section.pages.some(page => page.slug === slug || slug.startsWith(`${page.slug}/`))
	);
}
