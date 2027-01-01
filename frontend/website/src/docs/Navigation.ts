/**
 * A page in the docs.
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
 * A group of pages in the sidebar.
 */
export interface DocsSection {
	readonly title: string;
	readonly pages: readonly DocsPage[];
}

/**
 * Every section, in reading order. Adding a page takes an entry here and
 * a file at `pages/<slug>.mdx`.
 */
export const SECTIONS: readonly DocsSection[] = [
	{
		title: "Basics",
		pages: [
			{
				slug: "start/dashboard",
				title: "The dashboard",
				description: "Where every setting is, how saving works, and who can get in.",
				keywords: "save search settings access general home"
			},
			{
				slug: "start/permissions",
				title: "Permissions",
				description:
					"Who can use a command, who can be punished, and what Repaint itself needs.",
				keywords: "permissions roles access hierarchy admin moderator immune"
			}
		]
	},
	{
		title: "Guides",
		pages: [
			{
				slug: "guides/add-repaint",
				title: "Add Repaint to your server",
				description: "Invite the bot, move its role up, and try your first command.",
				keywords: "invite install setup role position"
			},
			{
				slug: "guides/first-setup",
				title: "Recommended setup",
				description:
					"Logs, punishments, spam, lockdown, and reports, in about twenty minutes.",
				keywords: "quickstart getting started recommended beginner"
			},
			{
				slug: "guides/block-scams-and-spam",
				title: "Block scams and spam",
				description: "Four rules against scam links, invites, mass pings, and floods.",
				keywords: "nitro scam links invite phishing filter words advertising"
			},
			{
				slug: "guides/stop-a-raid",
				title: "Stop a raid",
				description: "What to do right now, and how to prepare for the next one.",
				keywords: "raid attack join flood emergency lockdown mass ban"
			},
			{
				slug: "guides/set-up-ai",
				title: "Set up AI Auto Moderation",
				description: "Start with checks that don't use AI, then add message scanning.",
				keywords: "ai detection jev openai scanning risk flow start"
			},
			{
				slug: "guides/logging",
				title: "Set up logging",
				description: "Two channels, and what to send to each.",
				keywords: "log channel webhook mod logs"
			},
			{
				slug: "guides/reports-and-requests",
				title: "Set up reports and ban requests",
				description: "Let members report messages, and moderators ask for bans.",
				keywords: "report message ban request review channel reviewers"
			},
			{
				slug: "guides/new-moderators",
				title: "Set up trial moderators",
				description: "Let them warn and mute, and ask before they ban.",
				keywords: "trial helper junior staff ban request"
			},
			{
				slug: "guides/reasons-and-proof",
				title: "Require reasons and save proof",
				description: "Make sure every punishment can still be explained later.",
				keywords: "enforce reason evidence accountability files"
			},
			{
				slug: "guides/repeat-offenders",
				title: "Punish repeat offenders automatically",
				description: "Build a ladder of stronger punishments with escalation.",
				keywords: "strikes thresholds warn limit auto ban escalation three strikes"
			},
			{
				slug: "guides/appeals",
				title: "Handle an appeal",
				description: "Find out what happened, then shorten, lift, or undo it.",
				keywords: "unban appeal undo mistake remove infraction"
			},
			{
				slug: "guides/first-command",
				title: "Build your first command",
				description: "Make /hug in ten minutes, without code.",
				keywords: "custom command tutorial builder tag"
			},
			{
				slug: "guides/recipes",
				title: "Command recipes",
				description:
					"Whole commands to copy: a rules lookup, points, a vote, an application form, and more.",
				keywords: "examples template copy import json"
			},
			{
				slug: "guides/first-signal",
				title: "Send your first plugin signal",
				description: "From your own code to an open case, in about fifteen minutes.",
				keywords: "plugin tutorial api manifest signals curl javascript"
			}
		]
	},
	{
		title: "Commands",
		pages: [
			{
				slug: "commands/using-commands",
				title: "Using commands",
				description:
					"Slash commands, message commands, right-click menus, and their settings.",
				keywords:
					"prefix alias ephemeral duration flags permissions disable command nickname avatar userinfo ping help"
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
		title: "Moderation",
		pages: [
			{
				slug: "moderation/punishments",
				title: "Punishments",
				description:
					"Warn, mute, kick, and ban members, one at a time or up to 10 at once.",
				keywords: "warn mute kick ban timeout silence punish commands duration defaults"
			},
			{
				slug: "moderation/infractions",
				title: "Infractions and notes",
				description:
					"The record Repaint keeps of every punishment, and private notes about members.",
				keywords: "history cases list inspect delete clear edit notes"
			},
			{
				slug: "moderation/evidence",
				title: "Evidence",
				description: "Links, text, messages, and files saved with an infraction.",
				keywords: "proof screenshot attachment image upload files media"
			},
			{
				slug: "moderation/escalation",
				title: "Escalation and extra steps",
				description:
					"What Repaint does by itself when infractions add up, or after a punishment.",
				keywords: "thresholds strikes automatic roles after ban actions"
			},
			{
				slug: "moderation/reports",
				title: "Message reports",
				description: "Members report messages, and your reviewers decide what to do.",
				keywords: "report message flag review blacklist"
			},
			{
				slug: "moderation/ban-requests",
				title: "Ban requests",
				description: "A moderator asks for a ban, and a reviewer accepts or denies it.",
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
				description: "Stop members from talking in one channel, or in many at once.",
				keywords: "lock unlock lockdown channel freeze raid"
			},
			{
				slug: "moderation/messages",
				title: "Purge, search, and slowmode",
				description:
					"Delete messages in bulk, find old ones, and change a channel's slowmode.",
				keywords: "purge clear delete messages bulk search transcript slowmode"
			}
		]
	},
	{
		title: "Moderation dashboard",
		pages: [
			{
				slug: "moderation/dashboard",
				title: "About the moderation dashboard",
				description:
					"What it's for, who can open it, and what each of its pages shows.",
				keywords: "overview access staff website"
			},
			{
				slug: "moderation/queue",
				title: "Queue and cases",
				description:
					"Review AI cases, message reports, and ban requests on the dashboard.",
				keywords:
					"review confirm false positive move flag member case history age confirmation"
			},
			{
				slug: "moderation/records",
				title: "Members, evidence, and audit log",
				description:
					"Look up a member's history, and see everything done through Repaint.",
				keywords: "lookup history names linked accounts export csv who did"
			},
			{
				slug: "moderation/live",
				title: "Live and statistics",
				description:
					"What's happening right now, and how well your flows and moderators do.",
				keywords: "activity busiest channels signals hot numbers false positive rate"
			}
		]
	},
	{
		title: "Auto Moderation",
		pages: [
			{
				slug: "automod/overview",
				title: "About Auto Moderation",
				description: "The tools that watch your server, and how they differ.",
				keywords: "automod overview compare"
			},
			{
				slug: "automod/rules",
				title: "Message and name rules",
				description:
					"Check messages and names for words, links, and spam, and act on matches.",
				keywords:
					"advanced automod filter words regex links caps mentions spam bypass leetspeak homoglyph nickname dehoist"
			},
			{
				slug: "automod/native",
				title: "Discord's AutoMod",
				description: "Add Repaint's actions to the AutoMod rules built into Discord.",
				keywords: "native discord automod block"
			},
			{
				slug: "automod/join-protection",
				title: "Join protection",
				description: "Check each account as it joins, and act on the ones that fail.",
				keywords: "screening raid account age avatar quarantine"
			},
			{
				slug: "automod/adaptive-slowmode",
				title: "Adaptive slowmode",
				description:
					"Slowmode that rises when a channel gets busy, and drops when it calms down.",
				keywords: "automatic slowmode busy channel"
			},
			{
				slug: "automod/dictionaries",
				title: "Dictionaries",
				description:
					"Lists of words, patterns, and domains that your rules check against.",
				keywords: "blocklist blacklist whitelist allowlist word list regex"
			}
		]
	},
	{
		title: "AI Auto Moderation",
		pages: [
			{
				slug: "ai/overview",
				title: "About AI Auto Moderation",
				description:
					"How signals, scores, flows, and cases work together, and what uses AI.",
				keywords: "detection artificial intelligence machine learning score threshold"
			},
			{
				slug: "ai/content-scanning",
				title: "Content scanning",
				description: "AI that reads messages, images, and videos in context.",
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
					"Twelve checks on who joins, what they do, and how channels behave.",
				keywords: "alt accounts ban evasion young account peak hostile"
			},
			{
				slug: "ai/member-profiles",
				title: "Member profiles",
				description: "AI checks for names, pictures, and statuses.",
				keywords: "avatar username banner status impersonation name history"
			},
			{
				slug: "ai/flows",
				title: "Flows",
				description: "Decide when a case opens, and what happens at each score.",
				keywords: "case level threshold automatic review queue overflow test"
			},
			{
				slug: "ai/flow-steps",
				title: "Flow steps and conditions",
				description: "Every step a flow can run, with its conditions and variables.",
				keywords: "if switch route escalate ask jev conditions signal.weight"
			},
			{
				slug: "ai/alerts-and-review",
				title: "Alerts and review",
				description: "Where cases are posted, who can answer them, and how.",
				keywords: "reviewer confirm false positive alert channel age restricted"
			}
		]
	},
	{
		title: "Custom commands",
		pages: [
			{
				slug: "custom-commands/overview",
				title: "About custom commands",
				description:
					"What they can do, who can run them, and every setting a command has.",
				keywords:
					"custom command cooldown aliases permissions import export json preset"
			},
			{
				slug: "custom-commands/arguments",
				title: "Arguments",
				description: "What members fill in when they run a command.",
				keywords: "options parameters named choice autocomplete default"
			},
			{
				slug: "custom-commands/steps",
				title: "Steps",
				description: "Every step a command can run, with its settings and results.",
				keywords: "reply punish role wait schedule limits reference results"
			},
			{
				slug: "custom-commands/prompts-and-loops",
				title: "Prompts, forms, and loops",
				description: "Ask questions, wait for answers, and repeat steps.",
				keywords: "button menu modal form vote poll for each repeat"
			},
			{
				slug: "custom-commands/tables-and-memory",
				title: "Tables and memory",
				description: "Lists your commands look things up in, and values they remember.",
				keywords: "lookup store counter leaderboard points remember recall"
			}
		]
	},
	{
		title: "Messages",
		pages: [
			{
				slug: "messages/responses",
				title: "Responses",
				description: "Change the text of any message that Repaint sends.",
				keywords: "response embed component customize message editor dm"
			},
			{
				slug: "messages/templates",
				title: "Templates",
				description: "Variables, filters, conditions, and lists inside a message.",
				keywords: "variables if else each condition template syntax"
			},
			{
				slug: "messages/expressions",
				title: "Expressions",
				description: "Every operator and function, for math and conditions.",
				keywords: "functions coalesce operators formula math text random"
			},
			{
				slug: "messages/variables",
				title: "Variables",
				description: "Every value Repaint can fill in, and where you can use it.",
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
				description: "Every type of log, what's in it, and how to filter it.",
				keywords: "log channel webhook deleted edited messages joins"
			},
			{
				slug: "server/highlights",
				title: "Highlights",
				description: "Members get a DM when someone says a word they follow.",
				keywords: "keyword notify dm ping words"
			},
			{
				slug: "server/error-log",
				title: "Error log",
				description: "What Repaint tried and couldn't do, and how to fix it.",
				keywords: "errors failed fix reference mark as fixed"
			},
			{
				slug: "server/plans",
				title: "Plans and limits",
				description: "Compare Swatch and Paintbrush, and redeem a key.",
				keywords: "swatch paintbrush premium go free price limit tier plan redeem key"
			},
			{
				slug: "server/storage",
				title: "Storage and transcripts",
				description:
					"What Repaint saves, for how long, and what happens when it's full.",
				keywords: "transcript cache retention cleanup full quota"
			},
			{
				slug: "server/privacy",
				title: "Privacy for server owners",
				description: "Where your members' data goes, and how to share less of it.",
				keywords: "gdpr data delete erase ai provider rules"
			},
			{
				slug: "server/troubleshooting",
				title: "Troubleshooting",
				description: "Common problems, and what to check for each.",
				keywords: "error bug not working broken missing permissions help fix"
			}
		]
	},
	{
		title: "For developers",
		pages: [
			{
				slug: "plugins/connect",
				title: "Plugins",
				description: "Let another bot or service send signals to AI Auto Moderation.",
				keywords: "plugin integration api key app connect"
			},
			{
				slug: "plugins/api",
				title: "Plugin API",
				description: "Every endpoint, field, limit, and error.",
				keywords: "rest http endpoints rate limit errors"
			},
			{
				slug: "plugins/webhooks",
				title: "Webhooks",
				description: "Repaint tells your app when one of its cases changes.",
				keywords: "webhook signature hmac verify"
			}
		]
	}
];

/**
 * Every page, in reading order.
 */
export const PAGES: readonly DocsPage[] = SECTIONS.flatMap(section => section.pages);

/** Where pages that moved are now, so old links keep working. */
export const MOVED: Readonly<Record<string, string>> = {
	"start/add-repaint": "guides/add-repaint",
	"start/first-setup": "guides/first-setup",
	"custom-commands/first-command": "guides/first-command",
	"custom-commands/recipes": "guides/recipes",
	"plugins/first-signal": "guides/first-signal"
};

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
