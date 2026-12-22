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
				description:
					"Invite the bot, give its role the right position, and turn on the moderation commands.",
				keywords: "invite install setup role position"
			},
			{
				slug: "start/first-setup",
				title: "Recommended setup",
				description:
					"Set up logs, punishments, spam protection, raid protection, and message reports in about twenty minutes.",
				keywords: "quickstart getting started recommended beginner"
			},
			{
				slug: "start/permissions",
				title: "Permissions",
				description:
					"Who can use commands, who can be punished, and who can open the dashboard.",
				keywords: "permissions roles access hierarchy admin moderator immune"
			},
			{
				slug: "start/dashboard",
				title: "Use the dashboard",
				description: "Find settings, save changes, and see who changed what.",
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
				description:
					"What to do during a raid, and how to have Repaint stop the next one automatically.",
				keywords: "raid attack join flood emergency lockdown mass ban"
			},
			{
				slug: "guides/block-scams-and-spam",
				title: "Block scams and spam",
				description:
					"Create four rules that block scam links, server invites, mass mentions, and spam.",
				keywords: "nitro scam links invite phishing filter words advertising"
			},
			{
				slug: "guides/reasons-and-proof",
				title: "Require reasons and save proof",
				description:
					"Make moderators give a reason, and keep evidence after a message is deleted.",
				keywords: "enforce reason evidence accountability"
			},
			{
				slug: "guides/repeat-offenders",
				title: "Punish repeat offenders automatically",
				description: "Mute or ban members automatically after a number of warnings.",
				keywords: "strikes thresholds warn limit auto ban escalation three strikes"
			},
			{
				slug: "guides/new-moderators",
				title: "Set up trial moderators",
				description:
					"Let new moderators warn and mute members, and ask before they ban someone.",
				keywords: "trial helper junior staff ban request"
			},
			{
				slug: "guides/appeals",
				title: "Handle an appeal",
				description:
					"Find out what happened, then shorten, lift, or delete a punishment.",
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
					"How to punish members, lift a punishment, and change the settings.",
				keywords: "timeout silence punish commands duration defaults"
			},
			{
				slug: "moderation/infractions",
				title: "Infractions and notes",
				description: "Look up, change, and delete the records of past punishments.",
				keywords: "history cases list inspect delete clear edit notes"
			},
			{
				slug: "moderation/evidence",
				title: "Evidence",
				description: "Add links, text, and files to an infraction as proof.",
				keywords: "proof screenshot attachment image upload files media"
			},
			{
				slug: "moderation/escalation",
				title: "Escalation and extra steps",
				description:
					"Punish members after several infractions, and run extra actions after a punishment.",
				keywords: "thresholds strikes automatic roles after ban actions"
			},
			{
				slug: "moderation/reports",
				title: "Message reports",
				description: "Let members report messages to your moderators.",
				keywords: "report message flag review blacklist"
			},
			{
				slug: "moderation/ban-requests",
				title: "Ban requests",
				description: "Let moderators request a ban that a reviewer accepts or denies.",
				keywords: "request ban approval review"
			},
			{
				slug: "moderation/quick-actions",
				title: "Quick actions",
				description: "Mute a member or delete messages by reacting with an emoji.",
				keywords: "reaction emoji quick mute purge"
			},
			{
				slug: "moderation/lockdown",
				title: "Locks and lockdown",
				description:
					"Stop members from writing in one channel, or in many channels at once.",
				keywords: "lock unlock lockdown channel freeze raid"
			},
			{
				slug: "moderation/messages",
				title: "Purge, search, and slowmode",
				description:
					"Delete messages, find old messages, and limit how often members can write.",
				keywords: "purge clear delete messages bulk search transcript slowmode"
			},
			{
				slug: "moderation/dashboard",
				title: "The moderation dashboard",
				description:
					"Review cases, reports, and ban requests, and look up a member's history.",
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
				description: "Which tool to use for which problem, and where to start.",
				keywords: "automod overview compare"
			},
			{
				slug: "automod/rules",
				title: "Message and name rules",
				description: "Check messages and names for words, links, patterns, and spam.",
				keywords:
					"advanced automod filter words regex links caps mentions spam bypass leetspeak homoglyph nickname dehoist"
			},
			{
				slug: "automod/native",
				title: "Discord's AutoMod",
				description:
					"Have Repaint punish members when one of Discord's own AutoMod rules blocks a message.",
				keywords: "native discord automod block"
			},
			{
				slug: "automod/join-protection",
				title: "Join protection",
				description: "Check new accounts when they join, and detect raids.",
				keywords: "raid mode screening account age avatar quarantine"
			},
			{
				slug: "automod/adaptive-slowmode",
				title: "Adaptive slowmode",
				description: "Turn slowmode on automatically when a channel gets busy.",
				keywords: "automatic slowmode busy channel"
			},
			{
				slug: "automod/dictionaries",
				title: "Dictionaries",
				description: "Create lists of words, patterns, and domains for your rules.",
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
				description:
					"What signals, scores, flows, and cases are, and how to set everything up.",
				keywords: "detection artificial intelligence machine learning score threshold"
			},
			{
				slug: "ai/content-scanning",
				title: "Content scanning",
				description: "Use AI to check messages, images, and videos.",
				keywords:
					"jev openai moderation scan images nsfw sampling context filter bypass"
			},
			{
				slug: "ai/custom-signals",
				title: "Custom signals",
				description: "Describe what the AI should look for, in your own words.",
				keywords: "prompt instructions ai rule category"
			},
			{
				slug: "ai/risk-analysis",
				title: "Risk analysis",
				description:
					"Notice new accounts, returning banned members, join waves, and unusual activity.",
				keywords: "alt accounts ban evasion young account peak hostile"
			},
			{
				slug: "ai/member-profiles",
				title: "Member profiles",
				description: "Use AI to check names, profile pictures, and statuses.",
				keywords: "avatar username banner status impersonation name history"
			},
			{
				slug: "ai/flows",
				title: "Flows",
				description:
					"Choose which signals open a case, and what Repaint does at each score.",
				keywords: "case level threshold automatic review queue overflow"
			},
			{
				slug: "ai/flow-steps",
				title: "Flow steps and conditions",
				description: "Every action a flow can take, and how to use conditions.",
				keywords: "if switch route escalate ask jev conditions signal.weight"
			},
			{
				slug: "ai/alerts-and-review",
				title: "Alerts and review",
				description:
					"Where cases are posted, who can answer them, and what each answer does.",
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
					"Slash commands, message commands, durations, flags, and command settings.",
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
				description: "Build a command with an argument, a condition, and a counter.",
				keywords: "custom command tutorial builder tag"
			},
			{
				slug: "custom-commands/arguments",
				title: "Arguments",
				description: "Ask members for text, numbers, members, channels, and more.",
				keywords: "options parameters named choice autocomplete default"
			},
			{
				slug: "custom-commands/steps",
				title: "All steps",
				description: "What every step does, its results, and the limits of a command.",
				keywords: "reply punish role wait schedule limits reference results"
			},
			{
				slug: "custom-commands/prompts-and-loops",
				title: "Prompts, forms, and loops",
				description: "Ask questions with buttons, menus, and forms, and repeat steps.",
				keywords: "button menu modal form vote poll for each repeat"
			},
			{
				slug: "custom-commands/tables-and-memory",
				title: "Tables and memory",
				description: "Store lists, save values between runs, and show a leaderboard.",
				keywords: "lookup store counter leaderboard points remember recall"
			},
			{
				slug: "custom-commands/recipes",
				title: "Recipes",
				description:
					"Complete commands to copy, such as a rules lookup, a vote, and an application form.",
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
				description: "Change the text and look of any reply, DM, or log.",
				keywords: "response embed component customize message editor dm"
			},
			{
				slug: "messages/templates",
				title: "Templates",
				description: "Use variables, conditions, and lists in a message.",
				keywords: "variables if else each condition template syntax"
			},
			{
				slug: "messages/expressions",
				title: "Expressions",
				description: "Every operator and function for conditions and calculations.",
				keywords: "functions coalesce operators formula math text random"
			},
			{
				slug: "messages/variables",
				title: "Variables",
				description: "Every variable, and where you can use it.",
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
				description: "Choose which activity to log, and in which channel.",
				keywords: "log channel webhook deleted edited messages joins"
			},
			{
				slug: "server/highlights",
				title: "Highlights",
				description: "Let members get a DM when someone says a word they follow.",
				keywords: "keyword notify dm ping words"
			},
			{
				slug: "server/plans",
				title: "Plans and limits",
				description:
					"Compare the Swatch and Paintbrush plans, redeem a key, and see what happens when a plan ends.",
				keywords: "swatch paintbrush premium go free price limit tier plan redeem key"
			},
			{
				slug: "server/storage",
				title: "Storage and transcripts",
				description:
					"What Repaint saves, how long it's kept, and what happens when storage is full.",
				keywords: "transcript cache retention cleanup full quota"
			},
			{
				slug: "server/privacy",
				title: "Privacy for server owners",
				description:
					"What to tell your members, and how to limit which data is processed.",
				keywords: "gdpr data delete erase ai provider rules"
			},
			{
				slug: "server/troubleshooting",
				title: "Troubleshooting",
				description:
					"Solutions for common problems, such as missing commands or permissions.",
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
				description: "Let another bot or service send signals to AI Auto Moderation.",
				keywords: "plugin integration api key app"
			},
			{
				slug: "plugins/first-signal",
				title: "Send your first signal",
				description: "Send a signal from your own code, and see it open a case.",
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
				description: "Get a request when one of your app's cases changes.",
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
