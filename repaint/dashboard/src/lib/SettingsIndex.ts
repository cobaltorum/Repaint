// Written by scripts/SettingsIndex.ts. Run `bun run settings-index` instead of editing it.

/**
 * Every setting the settings search can find, and the page and address it's on.
 */
export const SETTINGS_INDEX: readonly {
	readonly title: string;
	readonly description: string;
	readonly page: string;
	readonly path: string;
	readonly where: string;
	readonly occurrence: number;
}[] = [
	{
		title: "Allowed users",
		description:
			"Members who can change this server's settings. The owner, administrators, and members with Manage Server always can.",
		page: "general",
		path: "",
		where: "General settings",
		occurrence: 0
	},
	{
		title: "Allowed roles",
		description: "Members with any of these roles can change this server's settings.",
		page: "general",
		path: "",
		where: "General settings",
		occurrence: 0
	},
	{
		title: "Allowed users",
		description: "Members who can open the moderation dashboard.",
		page: "general",
		path: "",
		where: "General settings",
		occurrence: 1
	},
	{
		title: "Allowed roles",
		description: "Members with any of these roles can open the moderation dashboard.",
		page: "general",
		path: "",
		where: "General settings",
		occurrence: 1
	},
	{
		title: "Check native permissions before saving",
		description: "",
		page: "general",
		path: "",
		where: "General settings",
		occurrence: 0
	},
	{
		title: "Prefixes",
		description: "What members type before a command's name.",
		page: "commands",
		path: "",
		where: "Commands",
		occurrence: 0
	},
	{
		title: "Mentioning Repaint runs commands",
		description: "Members can start a command with @Repaint instead of a prefix.",
		page: "commands",
		path: "",
		where: "Commands",
		occurrence: 0
	},
	{
		title: "Reply ephemerally",
		description: "Only the user that ran the command can see it's output.",
		page: "commands",
		path: "",
		where: "Commands",
		occurrence: 0
	},
	{
		title: "Delete error messages",
		description: "Messages about something going wrong remove themselves after this long.",
		page: "responses",
		path: "",
		where: "Responses",
		occurrence: 0
	},
	{
		title: "Let members use highlights",
		description:
			"Members follow words with /highlights and get a DM when someone says one in a channel they can see.",
		page: "highlights",
		path: "",
		where: "Highlights",
		occurrence: 0
	},
	{
		title: "Words per member",
		description: "",
		page: "highlights",
		path: "",
		where: "Highlights",
		occurrence: 0
	},
	{
		title: "Cooldown",
		description:
			"After someone sets off a member's highlight, more messages from them don't notify that member again until this has passed.",
		page: "highlights",
		path: "",
		where: "Highlights",
		occurrence: 0
	},
	{
		title: "Run rules",
		description: "Turn this off to pause every message and name rule at once.",
		page: "automod",
		path: "advanced",
		where: "Advanced Auto Moderation",
		occurrence: 0
	},
	{
		title: "Remove leading symbols",
		description:
			"Strips symbols such as ! from the start of names, so members can't sort themselves to the top of the member list. Runs apart from the name rules.",
		page: "automod",
		path: "advanced",
		where: "Advanced Auto Moderation",
		occurrence: 0
	},
	{
		title: "Run AI Auto Moderation",
		description: "While it's off, nothing new is checked. Open cases can still be reviewed.",
		page: "automod",
		path: "ai",
		where: "AI Auto Moderation",
		occurrence: 0
	},
	{
		title: "Scan content",
		description:
			"Turning this on adds a Content flow, unless a running flow already takes content.",
		page: "automod",
		path: "ai/content",
		where: "AI Auto Moderation",
		occurrence: 0
	},
	{
		title: "Back up image checks",
		description:
			"When Jev can't check an image, OpenAI checks it for sexual and graphic content instead. An image neither could check is flagged for a moderator, up to 10 an hour.",
		page: "automod",
		path: "ai/content",
		where: "AI Auto Moderation",
		occurrence: 0
	},
	{
		title: "Check for filter bypass",
		description:
			"Jev scores attempts to get your blocked words past a filter, such as misspellings, inserted symbols or look-alike letters. The words are sent with each message it checks.",
		page: "automod",
		path: "ai/content",
		where: "AI Auto Moderation",
		occurrence: 0
	},
	{
		title: "Screen new members",
		description:
			"Check every member who joins against the rules below. Bots are never screened.",
		page: "automod",
		path: "join-protection",
		where: "Join Protection",
		occurrence: 0
	},
	{
		title: "Detect raids",
		description: "Start raid mode when many members join at once.",
		page: "automod",
		path: "join-protection",
		where: "Join Protection",
		occurrence: 0
	},
	{
		title: "Calm period",
		description:
			"How long a channel must stay calm before Repaint lowers its slowmode by one step.",
		page: "automod",
		path: "slowmode",
		where: "Adaptive Slowmode",
		occurrence: 0
	},
	{
		title: "Record punishments done in Discord",
		description:
			"Bans and timeouts given in Discord itself, not through Repaint, still get an infraction.",
		page: "moderation",
		path: "punishments",
		where: "Punishments",
		occurrence: 0
	},
	{
		title: "Add purged messages as evidence",
		description:
			"When a moderator purges with a punishment, such as -m 10, the purge's transcript link is added to its evidence.",
		page: "moderation",
		path: "punishments",
		where: "Punishments",
		occurrence: 0
	},
	{
		title: "How long punishments last",
		description: "Used when a moderator doesn't say how long.",
		page: "moderation",
		path: "punishments",
		where: "Punishments",
		occurrence: 0
	},
	{
		title: "Infractions per page",
		description: "How many /list-infractions shows at once.",
		page: "moderation",
		path: "punishments",
		where: "Punishments",
		occurrence: 0
	},
	{
		title: "Can't be punished",
		description: "Members with these roles can't be warned, muted, kicked or banned.",
		page: "moderation",
		path: "punishments",
		where: "Punishments",
		occurrence: 0
	},
	{
		title: "Immune to one kind",
		description: "Members with these roles can still get the others.",
		page: "moderation",
		path: "punishments",
		where: "Punishments",
		occurrence: 0
	},
	{
		title: "Can delete evidence",
		description:
			"Anyone who can punish can add evidence. Deleting it, in Discord or on the moderation dashboard, takes one of these roles, Manage Server, or Administrator.",
		page: "moderation",
		path: "punishments",
		where: "Punishments",
		occurrence: 0
	},
	{
		title: "Messages in an evidence transcript",
		description:
			"When a moderator uses Punish Author or Add as Evidence on a message, Repaint saves it as a transcript with the author's messages before it. This is how many it saves in total.",
		page: "moderation",
		path: "punishments",
		where: "Punishments",
		occurrence: 0
	},
	{
		title: "Punishment commands",
		description:
			"Moderators can warn, mute, kick and ban with Repaint, and look up infractions. Commands that are off don't show up in Discord. Automatic punishments and punish buttons work either way.",
		page: "moderation",
		path: "punishments",
		where: "Punishments",
		occurrence: 0
	},
	{
		title: "Save files as evidence",
		description:
			"Files attached to a punishment or the evidence command are copied to a channel in your server, and the infraction links to that message.",
		page: "moderation",
		path: "punishments",
		where: "Punishments",
		occurrence: 0
	},
	{
		title: "Evidence channel",
		description:
			"Where files are posted. Pick an age-restricted channel only staff can see. Files already posted stay where they are if you change it.",
		page: "moderation",
		path: "punishments",
		where: "Punishments",
		occurrence: 0
	},
	{
		title: "Save files from replied messages",
		description:
			"When a moderator punishes someone or adds evidence by replying to a message, its files are saved too. --files and --no-files override this for one command.",
		page: "moderation",
		path: "punishments",
		where: "Punishments",
		occurrence: 0
	},
	{
		title: "Delete files with their evidence",
		description:
			"Deleting evidence, or its infraction, also deletes its files from the channel.",
		page: "moderation",
		path: "punishments",
		where: "Punishments",
		occurrence: 0
	},
	{
		title: "Delete evidence with its message",
		description:
			"Deleting a message in the evidence channel also deletes the evidence on it. Anyone who can delete messages there can then delete evidence, even without an evidence manager role.",
		page: "moderation",
		path: "punishments",
		where: "Punishments",
		occurrence: 0
	},
	{
		title: "Post files as spoilers",
		description: "Files stay hidden until someone clicks them.",
		page: "moderation",
		path: "punishments",
		where: "Punishments",
		occurrence: 0
	},
	{
		title: "For each action",
		description: "Whether moderators must give a reason, and whether the member gets a DM.",
		page: "moderation",
		path: "punishments",
		where: "Punishments",
		occurrence: 0
	},
	{
		title: "DM the member when an infraction changes",
		description: "",
		page: "moderation",
		path: "punishments",
		where: "Punishments",
		occurrence: 0
	},
	{
		title: "Let members report messages",
		description: "",
		page: "moderation",
		path: "reports",
		where: "Message reports",
		occurrence: 0
	},
	{
		title: "Review channel",
		description: "Where new reports are posted for reviewers.",
		page: "moderation",
		path: "reports",
		where: "Message reports",
		occurrence: 0
	},
	{
		title: "Reviewers",
		description:
			"Only members with these roles can review reports. Discord permissions don't count.",
		page: "moderation",
		path: "reports",
		where: "Message reports",
		occurrence: 0
	},
	{
		title: "Pinged for new reports",
		description: "",
		page: "moderation",
		path: "reports",
		where: "Message reports",
		occurrence: 0
	},
	{
		title: "Can't be reported",
		description: "Messages from members with these roles can't be reported.",
		page: "moderation",
		path: "reports",
		where: "Message reports",
		occurrence: 0
	},
	{
		title: "Blocked from reporting",
		description:
			"These members can't report messages. Blocks given from a report keep their end date.",
		page: "moderation",
		path: "reports",
		where: "Message reports",
		occurrence: 0
	},
	{
		title: "Reviewers also need Discord permissions",
		description:
			"Acting on a report also takes what doing it yourself would, such as /ban and Ban Members.",
		page: "moderation",
		path: "reports",
		where: "Message reports",
		occurrence: 0
	},
	{
		title: "Ask for a reason",
		description: "Reporters fill in a form before the report is sent.",
		page: "moderation",
		path: "reports",
		where: "Message reports",
		occurrence: 0
	},
	{
		title: "Only members' messages",
		description: "Messages from people who already left the server can't be reported.",
		page: "moderation",
		path: "reports",
		where: "Message reports",
		occurrence: 0
	},
	{
		title: "Delete reviewed reports",
		description:
			"Remove a report from the review channel once it's handled, instead of marking it.",
		page: "moderation",
		path: "reports",
		where: "Message reports",
		occurrence: 0
	},
	{
		title: "Resolving deletes the message",
		description: "Marking a report resolved also deletes the reported message.",
		page: "moderation",
		path: "reports",
		where: "Message reports",
		occurrence: 0
	},
	{
		title: "Disregard untouched reports",
		description: "Reports nobody reviews are closed after this long.",
		page: "moderation",
		path: "reports",
		where: "Message reports",
		occurrence: 0
	},
	{
		title: "When a reported message is deleted",
		description: "What happens to its waiting report, by who deleted it.",
		page: "moderation",
		path: "reports",
		where: "Message reports",
		occurrence: 0
	},
	{
		title: "Let moderators request bans",
		description: "",
		page: "moderation",
		path: "bans",
		where: "Ban requests",
		occurrence: 0
	},
	{
		title: "Review channel",
		description: "Where new requests are posted for reviewers.",
		page: "moderation",
		path: "bans",
		where: "Ban requests",
		occurrence: 0
	},
	{
		title: "Tell the requester",
		description: "Pings whoever asked for a ban to say whether it was accepted or denied.",
		page: "moderation",
		path: "bans",
		where: "Ban requests",
		occurrence: 0
	},
	{
		title: "Reviewers",
		description:
			"Only members with these roles can accept or deny requests. Discord permissions don't count.",
		page: "moderation",
		path: "bans",
		where: "Ban requests",
		occurrence: 0
	},
	{
		title: "Pinged for new requests",
		description: "",
		page: "moderation",
		path: "bans",
		where: "Ban requests",
		occurrence: 0
	},
	{
		title: "Can't be requested",
		description: "Members with these roles can't have a ban requested against them.",
		page: "moderation",
		path: "bans",
		where: "Ban requests",
		occurrence: 0
	},
	{
		title: "Reviewers also need Discord permissions",
		description:
			"Accepting a request also takes what banning yourself would: /ban and Ban Members.",
		page: "moderation",
		path: "bans",
		where: "Ban requests",
		occurrence: 0
	},
	{
		title: "Requests need a reason",
		description: "",
		page: "moderation",
		path: "bans",
		where: "Ban requests",
		occurrence: 0
	},
	{
		title: "Denials need a reason",
		description: "",
		page: "moderation",
		path: "bans",
		where: "Ban requests",
		occurrence: 0
	},
	{
		title: "Time out while waiting",
		description:
			"The member is timed out until the request is reviewed, if they're still in the server.",
		page: "moderation",
		path: "bans",
		where: "Ban requests",
		occurrence: 0
	},
	{
		title: "DM the member",
		description: "They're told about the ban before it happens.",
		page: "moderation",
		path: "bans",
		where: "Ban requests",
		occurrence: 0
	},
	{
		title: "Delete their recent messages",
		description: "How far back the ban deletes their messages. Discord allows up to 7 days.",
		page: "moderation",
		path: "bans",
		where: "Ban requests",
		occurrence: 0
	},
	{
		title: "Delete reviewed requests",
		description:
			"Remove a request from the review channel once it's handled, instead of marking it.",
		page: "moderation",
		path: "bans",
		where: "Ban requests",
		occurrence: 0
	},
	{
		title: "Quick actions per moderator",
		description: "",
		page: "moderation",
		path: "quick",
		where: "Quick actions",
		occurrence: 0
	},
	{
		title: "Permissions taken away",
		description: "Locked roles lose these in the channel until it's unlocked.",
		page: "moderation",
		path: "lockdown",
		where: "Lockdown",
		occurrence: 0
	},
	{
		title: "Locked roles",
		description: "The roles a lock applies to. With none, only @everyone is locked.",
		page: "moderation",
		path: "lockdown",
		where: "Lockdown",
		occurrence: 0
	},
	{
		title: "Locking needs a reason",
		description: "Moderators give a reason to lock or unlock.",
		page: "moderation",
		path: "lockdown",
		where: "Lockdown",
		occurrence: 0
	},
	{
		title: "Lockdown channels",
		description: "The channels /lockdown locks all at once.",
		page: "moderation",
		path: "lockdown",
		where: "Lockdown",
		occurrence: 0
	},
	{
		title: "Also ping @here",
		description: "",
		page: "moderation",
		path: "reports",
		where: "Message reports",
		occurrence: 0
	},
	{
		title: "Also ping @here",
		description: "",
		page: "moderation",
		path: "bans",
		where: "Ban requests",
		occurrence: 0
	},
	{
		title: "Also ping @everyone",
		description: "",
		page: "moderation",
		path: "reports",
		where: "Message reports",
		occurrence: 0
	},
	{
		title: "Also ping @everyone",
		description: "",
		page: "moderation",
		path: "bans",
		where: "Ban requests",
		occurrence: 0
	},
	{
		title: "Remind reviewers",
		description: "",
		page: "moderation",
		path: "reports",
		where: "Message reports",
		occurrence: 0
	},
	{
		title: "Remind reviewers",
		description: "",
		page: "moderation",
		path: "bans",
		where: "Ban requests",
		occurrence: 0
	}
];
