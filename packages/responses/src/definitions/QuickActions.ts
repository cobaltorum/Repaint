import { ComponentType } from "@discordjs/core";
import { defineResponses } from "../responses/Define.js";
import { card, CARD_FLAGS, divider, text, usage } from "./Cards.js";

import {
	ExecutorMemberVariableDefinitions,
	TargetMemberVariableDefinitions
} from "../responses/variables/Members.js";

import { InfractionVariableDefinitions } from "../responses/variables/Infractions.js";
import { createResponseVariableExample } from "../responses/variables/Utils.js";

/** Variables identifying a configured quick-action reaction. */
const ReactionVariables = {
	reaction: {
		type: "string",
		description: "The stable Unicode character or custom emoji ID used by the action.",
		example: "123456789012345678"
	},
	reaction_display: {
		type: "string",
		description: "The reaction formatted for display in Discord.",
		example: "<:hammer:123456789012345678>"
	}
} as const;

/** Variables describing a quick-action channel. */
const ChannelVariables = {
	channel_id: {
		type: "string",
		description: "The Discord ID of the channel containing the reacted message.",
		example: "123456789012345678"
	},
	channel_name: {
		type: "string",
		description: "The name of the channel containing the reacted message.",
		example: "general"
	},
	channel_mention: {
		type: "string",
		description: "A Discord mention for the channel containing the reacted message.",
		example: "<#123456789012345678>"
	}
} as const;

/** Variables describing a purge performed by a quick action. */
const PurgeVariables = {
	transcript_url: {
		type: "string",
		nullable: true,
		description: "The encrypted transcript link, or null when capture is unavailable.",
		example: "https://transcripts.example/t/transcript-id#decryption-key"
	},
	purge_requested: {
		type: "number",
		description: "The number of messages requested for deletion.",
		example: 25
	},
	purge_deleted: {
		type: "number",
		description: "The number of messages Discord accepted for deletion.",
		example: 24
	},
	purge_failed: {
		type: "number",
		description: "The number of message deletions that failed.",
		example: 1
	}
} as const;

/** Variables available while executing a reaction-triggered action. */
/** Why a moderator may not have Repaint do something they couldn't do themselves. */
const PermissionReasonVariableDefinitions = {
	permission_reason: {
		type: "string",
		description: "What stops them doing it themselves, such as not being able to use /ban.",
		example: "you need the Ban Members permission"
	}
} as const;

const ExecutionVariables = {
	...ExecutorMemberVariableDefinitions,
	...TargetMemberVariableDefinitions,
	...ReactionVariables,
	...ChannelVariables
} as const;

/**
 * The top of a quick action's log: what was done, by which reaction and where, beside the
 * member's avatar.
 *
 * @param title The action's name.
 * @returns The heading section.
 */
function quickActionHeading(title: string) {
	return {
		type: ComponentType.Section,
		components: [text(`### ${title}\n-# \${reaction_display} in \${channel_mention}`)],
		accessory: { type: ComponentType.Thumbnail, media: { url: "${target_avatar_url}" } }
	} as const;
}

/** How a quick action's purge went, with a link to what it deleted. */
const PURGE_SUMMARY =
	"**Purge**\nDeleted ${purge_deleted} of ${purge_requested} messages.{{#if purge_failed}} ${purge_failed} couldn't be deleted.{{/if}}{{#if transcript_url}}\n[View the deleted messages](${transcript_url}){{/if}}";

/** Variables available after a quick mute succeeds. */
const QuickMuteCompletionVariables = {
	...ExecutionVariables,
	...PurgeVariables,
	...InfractionVariableDefinitions,
	duration: {
		type: "string",
		description: "The mute duration formatted for people.",
		example: "1 hour"
	}
} as const;

/** One purged message, in the file of purged messages. */
const PurgedMessageVariables = {
	id: {
		type: "string",
		description: "The message's Discord ID.",
		example: "123456789012345679"
	},
	author_id: {
		type: "string",
		description: "The author's Discord ID.",
		example: "123456789012345678"
	},
	author_username: {
		type: "string",
		description: "The author's username, or their ID when it isn't known.",
		example: "example"
	},
	created_date: {
		type: "string",
		description: "When the message was sent, written out, such as 2026-11-28 09:12 UTC.",
		example: "2026-11-28 09:12 UTC"
	},
	content: {
		type: "string",
		description:
			"The message's text, with its attachments, embeds, and sticker noted after it.",
		example: "hello [Attachment: https://cdn.discordapp.com/attachments/1/2/image.png]"
	},
	reply_author_id: {
		type: "string",
		description: "The Discord ID of whoever wrote the message it replies to, or null.",
		example: "123456789012345680",
		nullable: true
	},
	reply_author_username: {
		type: "string",
		description: "The username of whoever wrote the message it replies to, or null.",
		example: "someone",
		nullable: true
	},
	reply_content: {
		type: "string",
		description:
			"The text of the message it replies to, or null when it isn't a reply or that message wasn't stored.",
		example: "what happened?",
		nullable: true
	}
} as const;

/** Variables available after a quick purge succeeds. */
const QuickPurgeCompletionVariables = {
	...ExecutionVariables,
	...PurgeVariables
} as const;

/** Variables for the file of purged messages. */
const PurgedMessagesFileVariables = {
	...QuickPurgeCompletionVariables,
	purged_messages: {
		type: "collection",
		description:
			"Every purged message Repaint had stored, newest first. Loop over it with `$each` to list them.",
		items: PurgedMessageVariables,
		example: [createResponseVariableExample(PurgedMessageVariables)]
	}
} as const;

/** Configurable responses used by quick-action management and execution. */
export const QuickActionResponseDefinitions = defineResponses({
	"quick.invalid_emoji": {
		label: "Quick Invalid Emoji",
		type: "error",
		variables: {},
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Invalid Argument**\nProvide one Unicode emoji or a custom emoji from this server."
						)
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"quick.mute_reason_length": {
		label: "Quick Mute Reason Length",
		type: "error",
		variables: {},
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Invalid Argument**\nProvide a reason of up to 1,024 characters."
						),
						...usage
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"quick.purge_amount_invalid": {
		label: "Quick Purge Amount Invalid",
		type: "error",
		variables: {},
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Invalid Argument**\nProvide a whole number of messages to purge."
						),
						...usage
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"quick.mutes_unavailable": {
		label: "Quick Mutes Unavailable",
		type: "error",
		variables: {},
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Config Error**\nQuick mutes have not been enabled on this server."
						)
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"quick.mutes_permission": {
		label: "Quick Mutes Permission",
		type: "error",
		variables: ExecutorMemberVariableDefinitions,
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Invalid Permissions**\nYou do not have a role allowed to manage quick mutes."
						)
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"quick.purges_unavailable": {
		label: "Quick Purges Unavailable",
		type: "error",
		variables: {},
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Config Error**\nQuick purges have not been enabled on this server."
						)
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"quick.purges_permission": {
		label: "Quick Purges Permission",
		type: "error",
		variables: ExecutorMemberVariableDefinitions,
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Invalid Permissions**\nYou do not have a role allowed to manage quick purges."
						)
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"quick.action_limit": {
		label: "Quick Action Limit",
		type: "error",
		variables: {
			action_name: {
				type: "string",
				description: "The plural name of the quick action being configured.",
				example: "quick mutes"
			},
			maximum_actions: {
				type: "number",
				description: "The maximum number of actions allowed per member.",
				example: 10
			}
		},
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Invalid Action**\nYou may configure at most ${maximum_actions} ${action_name}."
						)
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"quick.mute_exists": {
		label: "Quick Mute Exists",
		type: "error",
		variables: ReactionVariables,
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Invalid Action**\n${reaction_display} already has a quick mute configured."
						)
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"quick.mute_missing": {
		label: "Quick Mute Missing",
		type: "error",
		variables: ReactionVariables,
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Invalid Action**\n${reaction_display} does not have a quick mute configured."
						)
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"quick.mute_invalid_duration": {
		label: "Quick Mute Invalid Duration",
		type: "error",
		variables: {},
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Invalid Argument**\nQuick mute durations must be between 1 minute and 28 days."
						)
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"quick.mute_purge_limit": {
		label: "Quick Mute Purge Limit",
		type: "error",
		variables: {
			maximum_purge: {
				type: "number",
				description: "The largest purge allowed with a quick mute.",
				example: 100
			}
		},
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Invalid Argument**\nQuick mutes may purge at most ${maximum_purge} messages."
						)
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"quick.mute_added": {
		label: "Quick Mute Added",
		type: "normal",
		variables: {
			...ReactionVariables,
			duration_ms: {
				type: "number",
				description: "The configured mute duration in milliseconds.",
				example: 3_600_000
			},
			duration: {
				type: "string",
				description: "The configured mute duration formatted for people.",
				example: "1 hour"
			},
			reason: {
				type: "string",
				description: "The reason stored for the quick mute.",
				example: "Repeated rule violations."
			},
			purge_amount: {
				type: "number",
				description: "The number of recent target messages also deleted.",
				example: 10
			}
		},
		default: {
			content: "Added ${reaction_display} as a ${duration} quick mute with a ${purge_amount}-message purge.\nReason: ${reason}",
			allowed_mentions: { parse: [] }
		}
	},

	"quick.mute_removed": {
		label: "Quick Mute Removed",
		type: "normal",
		variables: ReactionVariables,
		default: {
			content: "Removed the quick mute for ${reaction_display}.",
			allowed_mentions: { parse: [] }
		}
	},

	"quick.mutes_empty": {
		label: "Quick Mutes Empty",
		type: "normal",
		variables: {},
		default: {
			content: "You do not have any quick mutes configured.",
			allowed_mentions: { parse: [] }
		}
	},

	"quick.mutes_list": {
		label: "Quick Mutes List",
		type: "normal",
		variables: {
			action_count: {
				type: "number",
				description: "The number of configured quick mutes.",
				example: 3
			},
			actions: {
				type: "string",
				description: "The formatted quick mute configuration list.",
				example: "🔨 → 1 hour · purge 10"
			}
		},
		default: {
			flags: CARD_FLAGS,
			components: [card([text("### Quick Mutes\n${actions}")], 0x2b2d31)],
			allowed_mentions: { parse: [] }
		}
	},

	"quick.mutes_cleared": {
		label: "Quick Mutes Cleared",
		type: "normal",
		variables: {
			action_count: {
				type: "number",
				description: "The number of quick mutes removed.",
				example: 3
			}
		},
		default: {
			content: "Cleared ${action_count} quick mutes.",
			allowed_mentions: { parse: [] }
		}
	},

	"quick.purge_exists": {
		label: "Quick Purge Exists",
		type: "error",
		variables: ReactionVariables,
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Invalid Action**\n${reaction_display} already has a quick purge configured."
						)
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"quick.purge_missing": {
		label: "Quick Purge Missing",
		type: "error",
		variables: ReactionVariables,
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Invalid Action**\n${reaction_display} does not have a quick purge configured."
						)
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"quick.purge_limit": {
		label: "Quick Purge Limit",
		type: "error",
		variables: {
			maximum_purge: {
				type: "number",
				description: "The largest quick purge allowed by this server.",
				example: 100
			}
		},
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Invalid Argument**\nQuick purges may delete at most ${maximum_purge} messages."
						)
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"quick.purge_added": {
		label: "Quick Purge Added",
		type: "normal",
		variables: {
			...ReactionVariables,
			purge_amount: {
				type: "number",
				description: "The number of recent messages deleted by the action.",
				example: 25
			}
		},
		default: {
			content: "Added ${reaction_display} as a ${purge_amount}-message quick purge.",
			allowed_mentions: { parse: [] }
		}
	},

	"quick.purge_removed": {
		label: "Quick Purge Removed",
		type: "normal",
		variables: ReactionVariables,
		default: {
			content: "Removed the quick purge for ${reaction_display}.",
			allowed_mentions: { parse: [] }
		}
	},

	"quick.purges_empty": {
		label: "Quick Purges Empty",
		type: "normal",
		variables: {},
		default: {
			content: "You do not have any quick purges configured.",
			allowed_mentions: { parse: [] }
		}
	},

	"quick.purges_list": {
		label: "Quick Purges List",
		type: "normal",
		variables: {
			action_count: {
				type: "number",
				description: "The number of configured quick purges.",
				example: 3
			},
			actions: {
				type: "string",
				description: "The formatted quick purge configuration list.",
				example: "🧹 → 25 messages"
			}
		},
		default: {
			flags: CARD_FLAGS,
			components: [card([text("### Quick Purges\n${actions}")], 0x2b2d31)],
			allowed_mentions: { parse: [] }
		}
	},

	"quick.purges_cleared": {
		label: "Quick Purges Cleared",
		type: "normal",
		variables: {
			action_count: {
				type: "number",
				description: "The number of quick purges removed.",
				example: 3
			}
		},
		default: {
			content: "Cleared ${action_count} quick purges.",
			allowed_mentions: { parse: [] }
		}
	},

	"quick_mute.permission": {
		label: "Quick Mute Permission",
		type: "error",
		variables: ExecutionVariables,
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Invalid Permissions**\n${executor_mention}, you no longer have a role allowed to use quick mutes."
						)
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"quick_mute.already_muted": {
		label: "Quick Mute Already Muted",
		type: "error",
		variables: ExecutionVariables,
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Invalid Action**\n${executor_mention}, ${target_mention} is already timed out."
						)
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"quick_mute.invalid_target": {
		label: "Quick Mute Invalid Target",
		type: "error",
		variables: ExecutionVariables,
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Invalid Argument**\n${executor_mention}, you cannot quick mute ${target_mention}."
						)
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"quick_mute.target_left": {
		label: "Quick Mute Target Left",
		type: "error",
		variables: ExecutionVariables,
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Invalid Action**\n${executor_mention}, ${target_mention} has left the server, so they can't be timed out."
						)
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"quick_mute.missing_discord_permission": {
		label: "Quick Mute Missing Discord Permission",
		type: "error",
		variables: { ...ExecutionVariables, ...PermissionReasonVariableDefinitions },
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Invalid Permissions**\n${executor_mention}, you can't quick mute ${target_mention}, because ${permission_reason}."
						)
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"quick_mute.immune": {
		label: "Quick Mute Immune",
		type: "error",
		variables: ExecutionVariables,
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Invalid Permissions**\n${executor_mention}, ${target_mention} has a role that is immune to mutes."
						)
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"quick_mute.hierarchy": {
		label: "Quick Mute Hierarchy",
		type: "error",
		variables: ExecutionVariables,
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Invalid Permissions**\n${executor_mention}, ${target_mention}'s highest role is not below yours."
						)
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"quick_mute.bot_hierarchy": {
		label: "Quick Mute Bot Hierarchy",
		type: "error",
		variables: ExecutionVariables,
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Invalid Permissions**\nI cannot quick mute ${target_mention} because their highest role is not below mine."
						)
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"quick_mute.bot_permission": {
		label: "Quick Mute Bot Permission",
		type: "error",
		variables: ExecutionVariables,
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Invalid Permissions**\nI need **Moderate Members** to quick mute ${target_mention}."
						)
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"quick_mute.failed": {
		label: "Quick Mute Failed",
		type: "error",
		variables: {
			...ExecutionVariables,
			sentry_id: {
				type: "string",
				description: "The Sentry event ID for the failed Discord operation.",
				example: "4f0f81ca9ce34ea3ad754f4ddfc214c8"
			}
		},
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Action Failed**\n${executor_mention}, quick muting ${target_mention} failed. Report this ID: `${sentry_id}`."
						)
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"quick_mute.done": {
		label: "Quick Mute Done",
		type: "normal",
		variables: QuickMuteCompletionVariables,
		default: {
			content: "${executor_mention}, quick muted ${target_mention} for **${duration}**{{#if purge_requested}} and deleted **${purge_deleted}/${purge_requested}** messages{{/if}}.{{#if transcript_url}} [View transcript](${transcript_url}){{/if}}",
			allowed_mentions: { parse: [] }
		}
	},

	"logging.quick_mute_done": {
		label: "Log Quick Mute Done",
		type: "normal",
		variables: QuickMuteCompletionVariables,
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						quickActionHeading("Quick Mute"),
						divider,
						text(
							"**Target:** ${target_mention} (`${target_id}`)\n**Executor:** ${executor_mention} (`${executor_id}`)\n**Duration:** ${duration}{{#if infraction_expires_timestamp}}, ends <t:${infraction_expires_timestamp}:R>{{/if}}{{#if infraction_reason}}\n**Reason:** ${infraction_reason}{{/if}}\n-# Infraction #${infraction_id}"
						),
						{ $if: "purge_requested", $then: divider },
						{ $if: "purge_requested", $then: text(PURGE_SUMMARY) }
					],
					0xef975c
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"quick_purge.permission": {
		label: "Quick Purge Permission",
		type: "error",
		variables: ExecutionVariables,
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Invalid Permissions**\n${executor_mention}, you no longer have a role allowed to use quick purges."
						)
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"quick_purge.bot_permission": {
		label: "Quick Purge Bot Permission",
		type: "error",
		variables: ExecutionVariables,
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Invalid Permissions**\nI need **Manage Messages** in ${channel_mention} to quick purge messages."
						)
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"quick_purge.missing_discord_permission": {
		label: "Quick Purge Missing Discord Permission",
		type: "error",
		variables: { ...ExecutionVariables, ...PermissionReasonVariableDefinitions },
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Invalid Permissions**\n${executor_mention}, you can't quick purge here, because ${permission_reason}."
						)
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"quick_purge.empty": {
		label: "Quick Purge Empty",
		type: "error",
		variables: {
			...ExecutionVariables,
			...PurgeVariables
		},
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Invalid Action**\n${executor_mention}, I could not find any recent messages from ${target_mention} to delete."
						)
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"quick_purge.failed": {
		label: "Quick Purge Failed",
		type: "error",
		variables: {
			...ExecutionVariables,
			...PurgeVariables
		},
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Action Failed**\n${executor_mention}, the quick purge deleted ${purge_deleted}/${purge_requested} messages and ${purge_failed} failed."
						)
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"quick_purge.done": {
		label: "Quick Purge Done",
		type: "normal",
		variables: QuickPurgeCompletionVariables,
		default: {
			content: "${executor_mention}, deleted **${purge_deleted}/${purge_requested}** messages from ${target_mention} in ${channel_mention}.{{#if transcript_url}} [View transcript](${transcript_url}){{/if}}",
			allowed_mentions: { parse: [] }
		}
	},

	"logging.quick_purge_done": {
		label: "Log Quick Purge Done",
		type: "normal",
		variables: QuickPurgeCompletionVariables,
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						quickActionHeading("Quick Purge"),
						divider,
						text(
							"**Target:** ${target_mention} (`${target_id}`)\n**Executor:** ${executor_mention} (`${executor_id}`)"
						),
						divider,
						text(PURGE_SUMMARY)
					],
					0x5865f2
				)
			],
			allowed_mentions: { parse: [] }
		}
	},
	"quick_purge.messages_file": {
		label: "Quick Purge Messages File",
		type: "normal",
		format: "text",
		variables: PurgedMessagesFileVariables,
		default: {
			content: [
				"Messages purged from @${target_username} (${target_id}) in #${channel_name} (${channel_id})\nPurged by @${executor_username} (${executor_id}): ${purge_deleted} deleted{{#if purge_failed}}, ${purge_failed} failed{{/if}}\n",
				{
					$each: "purged_messages",
					$as: "entry",
					$template:
						"{{#if entry.reply_content}}REPLY TO: @${entry.reply_author_username} (${entry.reply_author_id}) - ${entry.reply_content}\n └── {{/if}}[${entry.id}] [${entry.created_date}] @${entry.author_username} (${entry.author_id}) - ${entry.content}",
					$separator: "\n\n"
				}
			]
		}
	}
});
