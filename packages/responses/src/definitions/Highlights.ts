import { defineResponses } from "../responses/Define.js";
import { card, CARD_FLAGS, text, usage } from "./Cards.js";

/** Variables describing one highlight pattern. */
const PatternVariables = {
	highlight_pattern: {
		type: "string",
		description: "The highlight pattern involved in the operation.",
		example: "important\\s+message"
	}
} as const;

/** Variables describing one highlight channel scope. */
const ChannelScopeVariables = {
	channel_id: {
		type: "string",
		description: "The Discord ID of the scoped channel, thread, or category.",
		example: "123456789012345678"
	},
	channel_name: {
		type: "string",
		description: "The name of the scoped channel, thread, or category.",
		example: "general"
	},
	channel_mention: {
		type: "string",
		description: "A Discord mention for the scoped channel, thread, or category.",
		example: "<#123456789012345678>"
	},
	scope_type: {
		type: "string",
		description: "Whether the channel scope includes or excludes messages.",
		example: "included"
	}
} as const;

/** Variables describing one highlight blacklist user. */
const BlacklistedUserVariables = {
	user_id: {
		type: "string",
		description: "The Discord ID of the blacklist user.",
		example: "123456789012345678"
	},
	user_username: {
		type: "string",
		description: "The username of the blacklist user.",
		example: "example"
	},
	user_display_name: {
		type: "string",
		description: "The global display name of the blacklist user.",
		example: "Example"
	},
	user_mention: {
		type: "string",
		description: "A Discord mention for the blacklist user.",
		example: "<@123456789012345678>"
	}
} as const;

/** Configurable responses used by the highlights command and notification service. */
export const HighlightResponseDefinitions = defineResponses({
	"highlights.unavailable": {
		label: "Highlights Unavailable",
		type: "error",
		variables: {},
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Config Error**\nHighlights have not been enabled on this server."
						)
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"highlights.pattern_invalid": {
		label: "Highlights Pattern Invalid",
		type: "error",
		variables: PatternVariables,
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Invalid Argument**\n`${highlight_pattern}` is not a valid regular expression."
						),
						...usage
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"highlights.pattern_length": {
		label: "Highlights Pattern Length",
		type: "error",
		variables: {},
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Invalid Argument**\nProvide a pattern of up to 512 characters."
						),
						...usage
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"highlights.pattern_limit": {
		label: "Highlights Pattern Limit",
		type: "error",
		variables: {
			maximum_patterns: {
				type: "number",
				description: "The maximum number of patterns allowed per member.",
				example: 15
			}
		},
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Invalid Action**\nYou may configure at most ${maximum_patterns} highlight patterns."
						)
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"highlights.pattern_exists": {
		label: "Highlights Pattern Exists",
		type: "error",
		variables: PatternVariables,
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Invalid Action**\n`${highlight_pattern}` is already one of your highlight patterns."
						)
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"highlights.pattern_missing": {
		label: "Highlights Pattern Missing",
		type: "error",
		variables: PatternVariables,
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Invalid Action**\n`${highlight_pattern}` is not one of your highlight patterns."
						)
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"highlights.pattern_added": {
		label: "Highlights Pattern Added",
		type: "normal",
		variables: PatternVariables,
		default: {
			content: "Added `${highlight_pattern}` to your highlight patterns.",
			allowed_mentions: { parse: [] }
		}
	},

	"highlights.pattern_removed": {
		label: "Highlights Pattern Removed",
		type: "normal",
		variables: PatternVariables,
		default: {
			content: "Removed `${highlight_pattern}` from your highlight patterns.",
			allowed_mentions: { parse: [] }
		}
	},

	"highlights.patterns_cleared": {
		label: "Highlights Patterns Cleared",
		type: "normal",
		variables: {
			pattern_count: {
				type: "number",
				description: "The number of removed highlight patterns.",
				example: 3
			}
		},
		default: {
			content: "Cleared ${pattern_count} highlight patterns.",
			allowed_mentions: { parse: [] }
		}
	},

	"highlights.patterns_empty": {
		label: "Highlights Patterns Empty",
		type: "normal",
		variables: {},
		default: {
			content: "You have no highlight patterns to clear.",
			allowed_mentions: { parse: [] }
		}
	},

	"highlights.channel_not_found": {
		label: "Highlights Channel Not Found",
		type: "error",
		variables: {},
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Invalid Argument**\nThat channel could not be found."
						),
						...usage
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"highlights.channel_type_required": {
		label: "Highlights Channel Type Required",
		type: "error",
		variables: {},
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Missing Argument**\nChoose whether to `include` or `exclude` the channel."
						),
						...usage
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"highlights.channel_exists": {
		label: "Highlights Channel Exists",
		type: "error",
		variables: ChannelScopeVariables,
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Invalid Action**\n${channel_mention} is already in your highlight channel scopes."
						)
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"highlights.channel_missing": {
		label: "Highlights Channel Missing",
		type: "error",
		variables: ChannelScopeVariables,
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Invalid Action**\n${channel_mention} is not in your highlight channel scopes."
						)
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"highlights.channel_added": {
		label: "Highlights Channel Added",
		type: "normal",
		variables: ChannelScopeVariables,
		default: {
			content: "${scope_type} ${channel_mention} for your highlights.",
			allowed_mentions: { parse: [] }
		}
	},

	"highlights.channel_removed": {
		label: "Highlights Channel Removed",
		type: "normal",
		variables: ChannelScopeVariables,
		default: {
			content: "Removed ${channel_mention} from your highlight channel scopes.",
			allowed_mentions: { parse: [] }
		}
	},

	"highlights.channels_cleared": {
		label: "Highlights Channels Cleared",
		type: "normal",
		variables: {
			channel_count: {
				type: "number",
				description: "The number of removed channel scopes.",
				example: 3
			}
		},
		default: {
			content: "Cleared ${channel_count} highlight channel scopes.",
			allowed_mentions: { parse: [] }
		}
	},

	"highlights.channels_empty": {
		label: "Highlights Channels Empty",
		type: "normal",
		variables: {},
		default: {
			content: "You have no highlight channel scopes to clear.",
			allowed_mentions: { parse: [] }
		}
	},

	"highlights.user_not_found": {
		label: "Highlights User Not Found",
		type: "error",
		variables: {},
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Invalid Argument**\nThat user could not be found."
						),
						...usage
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"highlights.user_self": {
		label: "Highlights User Self",
		type: "error",
		variables: BlacklistedUserVariables,
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Invalid Argument**\nYou cannot blacklist yourself from your own highlights."
						)
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"highlights.user_exists": {
		label: "Highlights User Exists",
		type: "error",
		variables: BlacklistedUserVariables,
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Invalid Action**\n${user_mention} is already blocked from triggering your highlights."
						)
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"highlights.user_missing": {
		label: "Highlights User Missing",
		type: "error",
		variables: BlacklistedUserVariables,
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Invalid Action**\n${user_mention} is not blocked from triggering your highlights."
						)
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"highlights.user_added": {
		label: "Highlights User Added",
		type: "normal",
		variables: BlacklistedUserVariables,
		default: {
			content: "Blocked ${user_mention} from triggering your highlights.",
			allowed_mentions: { parse: [] }
		}
	},

	"highlights.user_removed": {
		label: "Highlights User Removed",
		type: "normal",
		variables: BlacklistedUserVariables,
		default: {
			content: "Allowed ${user_mention} to trigger your highlights again.",
			allowed_mentions: { parse: [] }
		}
	},

	"highlights.users_cleared": {
		label: "Highlights Users Cleared",
		type: "normal",
		variables: {
			user_count: {
				type: "number",
				description: "The number of removed blacklist users.",
				example: 3
			}
		},
		default: {
			content: "Cleared ${user_count} users from your highlight blacklist.",
			allowed_mentions: { parse: [] }
		}
	},

	"highlights.users_empty": {
		label: "Highlights Users Empty",
		type: "normal",
		variables: {},
		default: {
			content: "You have no users in your highlight blacklist.",
			allowed_mentions: { parse: [] }
		}
	},

	"highlights.list": {
		label: "Highlights List",
		type: "normal",
		variables: {
			pattern_count: {
				type: "number",
				description: "The number of configured patterns.",
				example: 2
			},
			patterns: {
				type: "string",
				description: "A formatted list of configured patterns.",
				example: "`important`\n`release\\s+today`"
			},
			included_channel_count: {
				type: "number",
				description: "The number of included channel scopes.",
				example: 1
			},
			included_channels: {
				type: "string",
				description: "A formatted list of included channel scopes.",
				example: "<#123456789012345678>"
			},
			excluded_channel_count: {
				type: "number",
				description: "The number of excluded channel scopes.",
				example: 1
			},
			excluded_channels: {
				type: "string",
				description: "A formatted list of excluded channel scopes.",
				example: "<#123456789012345678>"
			},
			blacklisted_user_count: {
				type: "number",
				description: "The number of blacklisted users.",
				example: 1
			},
			blacklisted_users: {
				type: "string",
				description: "A formatted list of blacklisted users.",
				example: "<@123456789012345678>"
			}
		},
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"### Your Highlights\n**Patterns (${pattern_count}):** ${patterns}\n**Included Channels (${included_channel_count}):** ${included_channels}\n**Excluded Channels (${excluded_channel_count}):** ${excluded_channels}\n**Blocked Users (${blacklisted_user_count}):** ${blacklisted_users}"
						)
					],
					0x5865f2
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"highlights.cleared": {
		label: "Highlights Cleared",
		type: "normal",
		variables: {},
		default: {
			content: "Cleared all of your highlight settings.",
			allowed_mentions: { parse: [] }
		}
	},

	"highlights.empty": {
		label: "Highlights Empty",
		type: "normal",
		variables: {},
		default: {
			content: "You have no highlights configured.",
			allowed_mentions: { parse: [] }
		}
	},

	"highlights.notification": {
		label: "Highlights Notification",
		type: "normal",
		variables: {
			...PatternVariables,
			message_id: {
				type: "string",
				description: "The Discord ID of the message that matched.",
				example: "123456789012345678"
			},
			message_url: {
				type: "string",
				description: "The URL that opens the matching message.",
				example: "https://discord.com/channels/123/456/789"
			},
			message_content: {
				type: "string",
				description: "The content of the matching message.",
				example: "This is an important message."
			},
			message_created_at: {
				type: "string",
				description: "The ISO timestamp at which the matching message was created.",
				example: "2026-10-19T12:00:00.000Z"
			},
			message_created_timestamp: {
				type: "number",
				description: "The Unix timestamp at which the matching message was created.",
				example: 1_792_411_200
			},
			message_attachment_count: {
				type: "number",
				description: "The number of attachments on the matching message.",
				example: 1
			},
			message_attachment_urls: {
				type: "string",
				description: "Newline-separated URLs for the matching message's attachments.",
				example: "https://cdn.discordapp.com/attachments/example.png"
			},
			channel_id: ChannelScopeVariables.channel_id,
			channel_name: ChannelScopeVariables.channel_name,
			channel_mention: ChannelScopeVariables.channel_mention,
			author_id: {
				type: "string",
				description: "The Discord ID of the matching message's author.",
				example: "123456789012345678"
			},
			author_username: {
				type: "string",
				description: "The username of the matching message's author.",
				example: "example"
			},
			author_display_name: {
				type: "string",
				description: "The guild or global display name of the message's author.",
				example: "Example"
			},
			author_tag: {
				type: "string",
				description: "The Discord tag of the matching message's author.",
				example: "example"
			},
			author_mention: {
				type: "string",
				description: "A Discord mention for the matching message's author.",
				example: "<@123456789012345678>"
			},
			author_avatar_url: {
				type: "string",
				description: "The guild avatar URL of the author, or their global avatar URL.",
				example: "https://cdn.discordapp.com/avatars/123/avatar.png"
			},
			author_global_avatar_url: {
				type: "string",
				description: "The global avatar URL of the matching message's author.",
				example: "https://cdn.discordapp.com/avatars/123/avatar.png"
			},
			author_is_bot: {
				type: "boolean",
				description: "Whether the matching message's author is a bot.",
				example: false
			}
		},
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"### Message from @${author_username}\nSent by ${author_mention} on <t:${message_created_timestamp}:f> `|` [Jump to message](${message_url}) `|` ```\n${message_content}\n```\n**Pattern matched in ${channel_mention}:** `${highlight_pattern}`\n-# <t:${message_created_timestamp}:f>"
						)
					],
					0x3498db
				)
			],
			allowed_mentions: { parse: [] }
		}
	}
});
