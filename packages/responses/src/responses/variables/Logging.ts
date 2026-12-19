/**
 * Metadata shared by all server event logs.
 */
export const LogEventVariableDefinitions = {
	event: {
		type: "string",
		description: "The name of the recorded event.",
		example: "message_delete"
	}
} as const;

/**
 * The channel in which a logged event occurred.
 */
export const LogChannelVariableDefinitions = {
	channel_id: {
		type: "string",
		description: "The source channel ID, when available.",
		example: "234567890123456789"
	},

	channel_mention: {
		type: "string",
		description: "A mention for the source channel.",
		example: "<#234567890123456789>"
	}
} as const;

/**
 * The member, role, or channel affected by an event.
 */
export const LogTargetVariableDefinitions = {
	target_id: {
		type: "string",
		description: "The affected member, role, or channel ID.",
		example: "123456789012345678"
	},

	target_mention: {
		type: "string",
		description: "A mention for the affected entity.",
		example: "<@123456789012345678>"
	},

	target_name: {
		type: "string",
		description: "The captured name of the affected entity.",
		example: "general"
	}
} as const;

/**
 * Captured identity, source channel, and attachments for a single message.
 */
export const MessageLogVariableDefinitions = {
	...LogEventVariableDefinitions,
	...LogChannelVariableDefinitions,

	target_id: {
		type: "string",
		description: "The captured message author ID.",
		example: "123456789012345678"
	},

	target_mention: {
		type: "string",
		description: "A mention for the captured message author.",
		example: "<@123456789012345678>"
	},

	message_id: {
		type: "string",
		description: "The affected message ID.",
		example: "345678901234567890"
	},

	message_url: {
		type: "string",
		description: "A link to the original message.",
		example: "https://discord.com/channels/456789012345678901/234567890123456789/345678901234567890"
	},

	attachment_urls: {
		type: "string",
		description: "Captured attachment URLs separated by newlines.",
		example: "https://cdn.discordapp.com/attachments/example.png"
	},

	attachment_urls_short: {
		type: "string",
		description: "Attachment URLs trimmed to fit an embed field.",
		example: "https://cdn.discordapp.com/attachments/example.png"
	}
} as const;

/**
 * Captured text for a deleted message.
 */
export const MessageContentLogVariableDefinitions = {
	message_content: {
		type: "string",
		description: "The captured message text.",
		example: "A message captured before deletion."
	},

	message_content_short: {
		type: "string",
		description: "Message text trimmed to fit an embed field.",
		example: "A message captured before deletion."
	}
} as const;

/**
 * Optional stored reply context for single-message logs.
 */
export const MessageReferenceLogVariableDefinitions = {
	has_reference: {
		type: "boolean",
		description: "Whether an available, in-scope referenced message is included.",
		example: true
	},

	reference_id: {
		type: "string",
		description: "The stored referenced message ID.",
		example: "123456789012345670"
	},

	reference_author_id: {
		type: "string",
		description: "The referenced message author ID.",
		example: "123456789012345678"
	},

	reference_author_mention: {
		type: "string",
		description: "A mention for the referenced message author.",
		example: "<@123456789012345678>"
	},

	reference_channel_id: {
		type: "string",
		description: "The referenced message channel ID.",
		example: "234567890123456789"
	},

	reference_channel_mention: {
		type: "string",
		description: "A mention for the referenced message channel.",
		example: "<#234567890123456789>"
	},

	reference_content: {
		type: "string",
		description: "The full stored referenced message text.",
		example: "The original message being replied to."
	},

	reference_content_short: {
		type: "string",
		description: "Referenced message text trimmed to fit an embed field.",
		example: "The original message being replied to."
	},

	reference_attachment_urls: {
		type: "string",
		description: "Referenced message attachment URLs separated by newlines.",
		example: "https://cdn.discordapp.com/attachments/example.png"
	},

	reference_attachment_urls_short: {
		type: "string",
		description: "Referenced attachment URLs trimmed to fit an embed field.",
		example: "https://cdn.discordapp.com/attachments/example.png"
	},

	reference_url: {
		type: "string",
		description: "A jump link to the referenced message.",
		example: "https://discord.com/channels/456789012345678901/234567890123456789/123456789012345670"
	},

	reference_created_at: {
		type: "string",
		description: "The ISO timestamp of the referenced message.",
		example: "2026-11-15T12:00:00.000Z"
	}
} as const;

/**
 * The deleted message count and optional encrypted transcript.
 */
export const BulkMessageLogVariableDefinitions = {
	...LogEventVariableDefinitions,
	...LogChannelVariableDefinitions,

	count: { type: "string", description: "The number of deleted messages.", example: "12" },

	transcript_url: {
		type: "string",
		description: "The encrypted transcript URL, or an empty string.",
		example: "https://transcripts.example/t/example#decryption-key"
	}
} as const;

/**
 * Captured membership and account details for joins, leaves, and updates.
 */
export const MemberLogVariableDefinitions = {
	...LogEventVariableDefinitions,
	...LogTargetVariableDefinitions,

	target_avatar_url: {
		type: "string",
		description: "The affected member's avatar URL, when available.",
		example: "https://cdn.discordapp.com/embed/avatars/0.png"
	},

	account_created_timestamp: {
		type: "string",
		description: "The affected member's account creation time in Unix seconds.",
		example: "1791662400"
	},

	joined_timestamp: {
		type: "string",
		description: "The affected member's guild join time in Unix seconds, when known.",
		example: "1791662400"
	},

	member_roles: {
		type: "string",
		description: "The affected member's captured role mentions, bounded for an embed field.",
		example: "<@&123456789012345678>"
	}
} as const;

/**
 * Snapshots and a change summary for an updated entity.
 */
export const LogChangeVariableDefinitions = {
	before: {
		type: "string",
		description: "The relevant values before the change, or an unavailable notice.",
		example: "Previous message text."
	},

	before_short: {
		type: "string",
		description: "The previous value trimmed to fit an embed field.",
		example: "Previous message text."
	},

	after: {
		type: "string",
		description: "The relevant values after the change.",
		example: "Updated message text."
	},

	after_short: {
		type: "string",
		description: "The current value trimmed to fit an embed field.",
		example: "Updated message text."
	},

	changes: {
		type: "string",
		description: "A summary of the fields changed.",
		example: "**Nickname:** Alex → Alex S."
	}
} as const;
