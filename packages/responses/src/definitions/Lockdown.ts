import { defineResponses } from "../responses/Define.js";
import { card, CARD_FLAGS, text, usage } from "./Cards.js";
import { ExecutorMemberVariableDefinitions } from "../responses/variables/Members.js";

/**
 * Variables shared by responses about one locked or unlocked channel.
 */
const ChannelLockVariableDefinitions = {
	...ExecutorMemberVariableDefinitions,
	channel_id: {
		type: "string",
		description: "The channel being locked or unlocked.",
		example: "123456789012345678"
	},
	channel_mention: {
		type: "string",
		description: "A mention of the channel being locked or unlocked.",
		example: "<#123456789012345678>"
	},
	lock_reason: {
		type: "string",
		description: "The reason given by the moderator, or null when none was given.",
		example: "Raid in progress",
		nullable: true
	},
	lock_expires_timestamp: {
		type: "number",
		description:
			"When the lock ends on its own, as a Unix timestamp in seconds, or null when it lasts until it is removed.",
		example: 1767225600,
		nullable: true
	}
} as const;

/**
 * Variables describing the channel a lockdown was started or ended from.
 */
const StartingChannelVariableDefinitions = {
	starting_channel_id: {
		type: "string",
		description: "The channel the lockdown command was used in.",
		example: "123456789012345670"
	},
	starting_channel_name: {
		type: "string",
		description:
			"The name of the channel the lockdown command was used in, or null when it could not be found.",
		example: "announcements",
		nullable: true
	},
	starting_channel_mention: {
		type: "string",
		description: "A mention of the channel the lockdown command was used in.",
		example: "<#123456789012345670>"
	}
} as const;

/**
 * Variables shared by responses about a server lockdown.
 */
const LockdownVariableDefinitions = {
	...ExecutorMemberVariableDefinitions,
	...StartingChannelVariableDefinitions,
	lock_reason: {
		type: "string",
		description: "The reason given by the moderator, or null when none was given.",
		example: "Raid in progress",
		nullable: true
	},
	lock_expires_timestamp: {
		type: "number",
		description:
			"When the lockdown ends on its own, as a Unix timestamp in seconds, or null when it lasts until it is removed.",
		example: 1767225600,
		nullable: true
	}
} as const;

/**
 * Variables for the notification posted in each channel a lockdown changes.
 */
const LockdownChannelVariableDefinitions = {
	...ChannelLockVariableDefinitions,
	...StartingChannelVariableDefinitions
} as const;

/**
 * Variables describing the outcome of a server lockdown.
 */
const LockdownResultVariableDefinitions = {
	...LockdownVariableDefinitions,
	lockdown_total: {
		type: "number",
		description: "The number of channels configured for lockdown.",
		example: 12
	},
	lockdown_changed: {
		type: "number",
		description: "The number of channels that were locked or unlocked.",
		example: 10
	},
	lockdown_skipped: {
		type: "string",
		description:
			"Mentions of the channels that were already in the requested state, or null when there were none.",
		example: "<#123456789012345678>",
		nullable: true
	},
	lockdown_failed: {
		type: "string",
		description:
			"Mentions of the channels that could not be changed or no longer exist, or null when there were none.",
		example: "<#123456789012345679>",
		nullable: true
	}
} as const;

/** The red used by every error embed. */
const ERROR_COLOR = 0xed4245;

export const LockdownResponseDefinitions = defineResponses({
	"lock.invalid_channel": {
		label: "Lock Invalid Channel",
		type: "error",
		variables: {},
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Invalid Argument**\nChoose a text, voice, forum, or announcement channel in this server."
						),
						...usage
					],
					ERROR_COLOR
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"lock.bot_permission": {
		label: "Lock Bot Permission",
		type: "error",
		variables: {
			...ChannelLockVariableDefinitions,
			permission_name: {
				type: "string",
				description: "The permission Repaint is missing in the channel.",
				example: "Manage Permissions"
			}
		},
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Invalid Permissions**\nI need the **${permission_name}** permission in ${channel_mention} to change its permissions."
						)
					],
					ERROR_COLOR
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"lock.bot_lockout": {
		label: "Lock Bot Lockout",
		type: "error",
		variables: ChannelLockVariableDefinitions,
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Invalid Permissions**\nLocking ${channel_mention} would also take those permissions from me, so I couldn't unlock it again. Give my role an override in the channel that allows them, or give me Administrator."
						)
					],
					ERROR_COLOR
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"lock.reason_required": {
		label: "Lock Reason Required",
		type: "error",
		variables: ExecutorMemberVariableDefinitions,
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Missing Argument**\nYou must provide a reason to lock or unlock channels."
						),
						...usage
					],
					ERROR_COLOR
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"lock.reason_too_long": {
		label: "Lock Reason Too Long",
		type: "error",
		variables: ExecutorMemberVariableDefinitions,
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Invalid Argument**\nLock reasons cannot be longer than 1,024 characters."
						)
					],
					ERROR_COLOR
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"lock.invalid_duration": {
		label: "Lock Invalid Duration",
		type: "error",
		variables: ExecutorMemberVariableDefinitions,
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Invalid Argument**\nThe duration is invalid. Provide a duration between 1 minute and 1 year."
						),
						...usage
					],
					ERROR_COLOR
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"lock.already_locked": {
		label: "Lock Already Locked",
		type: "error",
		variables: ChannelLockVariableDefinitions,
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[text("**Invalid Action**\n${channel_mention} is already locked.")],
					ERROR_COLOR
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"lock.failed": {
		label: "Lock Failed",
		type: "error",
		variables: ChannelLockVariableDefinitions,
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Action Failed**\n${channel_mention} could not be locked. Please check my permissions and try again."
						)
					],
					ERROR_COLOR
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"lock.done": {
		label: "Lock Done",
		type: "normal",
		variables: ChannelLockVariableDefinitions,
		default: {
			content: "Locked ${channel_mention}{{#if lock_expires_timestamp}} until <t:${lock_expires_timestamp}:f>{{/if}}.",
			allowed_mentions: { parse: [] }
		}
	},

	"lock.notification": {
		label: "Lock Channel Notification",
		type: "normal",
		variables: ChannelLockVariableDefinitions,
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"### Channel Locked\nThis channel has been locked.{{#if lock_reason}}\n**Reason:** ${lock_reason}{{/if}}{{#if lock_expires_timestamp}}\n**Ends:** <t:${lock_expires_timestamp}:f> (<t:${lock_expires_timestamp}:R>){{/if}}"
						)
					],
					0xe67e22
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"unlock.not_locked": {
		label: "Unlock Not Locked",
		type: "error",
		variables: ChannelLockVariableDefinitions,
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[text("**Invalid Action**\n${channel_mention} is not locked.")],
					ERROR_COLOR
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"unlock.failed": {
		label: "Unlock Failed",
		type: "error",
		variables: ChannelLockVariableDefinitions,
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Action Failed**\n${channel_mention} could not be unlocked. Please check my permissions and try again."
						)
					],
					ERROR_COLOR
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"unlock.done": {
		label: "Unlock Done",
		type: "normal",
		variables: ChannelLockVariableDefinitions,
		default: {
			content: "Unlocked ${channel_mention}.",
			allowed_mentions: { parse: [] }
		}
	},

	"unlock.notification": {
		label: "Unlock Channel Notification",
		type: "normal",
		variables: ChannelLockVariableDefinitions,
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"### Channel Unlocked\nThis channel has been unlocked.{{#if lock_reason}}\n**Reason:** ${lock_reason}{{/if}}"
						)
					],
					0x57f287
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"lockdown.not_configured": {
		label: "Lockdown Not Configured",
		type: "error",
		variables: LockdownVariableDefinitions,
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Config Error**\nNo lockdown channels have been set up in this server."
						)
					],
					ERROR_COLOR
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"lockdown.busy": {
		label: "Lockdown Busy",
		type: "error",
		variables: LockdownVariableDefinitions,
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Invalid Action**\nA lockdown is already being started or ended in this server. Wait for it to finish."
						)
					],
					ERROR_COLOR
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"lockdown.started": {
		label: "Lockdown Started",
		type: "normal",
		variables: LockdownResultVariableDefinitions,
		default: {
			content: "Locked **${lockdown_changed}** of **${lockdown_total}** {{#if lockdown_total == 1}}channel{{else}}channels{{/if}}{{#if lock_expires_timestamp}} until <t:${lock_expires_timestamp}:f>{{/if}}.{{#if lockdown_skipped}}\nAlready locked: ${lockdown_skipped}{{/if}}{{#if lockdown_failed}}\nCould not lock: ${lockdown_failed}{{/if}}",
			allowed_mentions: { parse: [] }
		}
	},

	"lockdown.ended": {
		label: "Lockdown Ended",
		type: "normal",
		variables: LockdownResultVariableDefinitions,
		default: {
			content: "Unlocked **${lockdown_changed}** of **${lockdown_total}** {{#if lockdown_total == 1}}channel{{else}}channels{{/if}}.{{#if lockdown_skipped}}\nNot locked: ${lockdown_skipped}{{/if}}{{#if lockdown_failed}}\nCould not unlock: ${lockdown_failed}{{/if}}",
			allowed_mentions: { parse: [] }
		}
	},

	"lockdown.starting": {
		label: "Lockdown Starting",
		type: "normal",
		variables: LockdownVariableDefinitions,
		default: {
			content: "Lockdown starting...",
			allowed_mentions: { parse: [] }
		}
	},

	"lockdown.ending": {
		label: "Lockdown Ending",
		type: "normal",
		variables: LockdownVariableDefinitions,
		default: {
			content: "Lockdown ending...",
			allowed_mentions: { parse: [] }
		}
	},

	"lockdown.start_announcement": {
		label: "Lockdown Start Announcement",
		type: "normal",
		variables: LockdownResultVariableDefinitions,
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"### Server Locked\nThis server has been put into lockdown.{{#if lock_reason}}\n**Reason:** ${lock_reason}{{/if}}{{#if lock_expires_timestamp}}\n**Ends:** <t:${lock_expires_timestamp}:f> (<t:${lock_expires_timestamp}:R>){{/if}}"
						)
					],
					0xe67e22
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"lockdown.end_announcement": {
		label: "Lockdown End Announcement",
		type: "normal",
		variables: LockdownResultVariableDefinitions,
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"### Server Unlocked\nThe server lockdown has ended.{{#if lock_reason}}\n**Reason:** ${lock_reason}{{/if}}"
						)
					],
					0x57f287
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"lockdown.start_notification": {
		label: "Lockdown Start Channel Notification",
		type: "normal",
		variables: LockdownChannelVariableDefinitions,
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"### Server Locked\nThis channel has been locked as part of a server lockdown.{{#if lock_reason}}\n**Reason:** ${lock_reason}{{/if}}{{#if lock_expires_timestamp}}\n**Ends:** <t:${lock_expires_timestamp}:f> (<t:${lock_expires_timestamp}:R>){{/if}}"
						)
					],
					0xe67e22
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"lockdown.end_notification": {
		label: "Lockdown End Channel Notification",
		type: "normal",
		variables: LockdownChannelVariableDefinitions,
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"### Server Unlocked\nThe server lockdown has ended and this channel is unlocked.{{#if lock_reason}}\n**Reason:** ${lock_reason}{{/if}}"
						)
					],
					0x57f287
				)
			],
			allowed_mentions: { parse: [] }
		}
	}
});
