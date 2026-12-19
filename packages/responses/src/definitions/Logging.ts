import { defineResponses } from "../responses/Define.js";
import { card, CARD_FLAGS, divider, text } from "./Cards.js";
import {
	LogEventVariableDefinitions,
	LogChannelVariableDefinitions,
	LogTargetVariableDefinitions,
	MessageLogVariableDefinitions,
	MessageContentLogVariableDefinitions,
	MessageReferenceLogVariableDefinitions,
	BulkMessageLogVariableDefinitions,
	MemberLogVariableDefinitions,
	LogChangeVariableDefinitions
} from "../responses/variables/Logging.js";

/**
 * The replied-to message, quoted under the default message logs when there is one. Its text is
 * trimmed further so the whole log stays within Discord's limit.
 */
const ReferenceText = {
	$if: "has_reference",
	$then: text(
		"**In reply to** ${reference_author_mention} (`${reference_author_id}`) in ${reference_channel_mention}\n" +
			">>> [Jump to message](${reference_url})\n${reference_content_short|truncate:500}" +
			"{{#if reference_attachment_urls}}\n${reference_attachment_urls_short|truncate:300}{{/if}}"
	)
} as const;

/**
 * Configurable event logs, with mentions disabled by default.
 */
export const LoggingResponseDefinitions = defineResponses({
	"logging.message_delete": {
		label: "Log Message Delete",
		type: "normal",
		variables: {
			...MessageLogVariableDefinitions,
			...MessageContentLogVariableDefinitions,
			...MessageReferenceLogVariableDefinitions
		},
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"### Message Deleted\n-# Message ID: ${message_id} • <t:${current_unix_timestamp}:f>\n**Author:** ${target_mention} (`${target_id}`)\n**Channel:** ${channel_mention}"
						),
						divider,
						text(">>> ${message_content_short}"),
						{
							$if: "attachment_urls",
							$then: text("**Attachments**\n${attachment_urls_short}")
						},
						{ $if: "has_reference", $then: divider },
						ReferenceText
					],
					15548997
				)
			],

			allowed_mentions: {
				parse: []
			}
		}
	},

	"logging.message_update": {
		label: "Log Message Update",
		type: "normal",
		variables: {
			...MessageLogVariableDefinitions,
			...MessageReferenceLogVariableDefinitions,
			before: LogChangeVariableDefinitions.before,
			before_short: LogChangeVariableDefinitions.before_short,
			after: LogChangeVariableDefinitions.after,
			after_short: LogChangeVariableDefinitions.after_short
		},
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"### Message Updated\n-# Message ID: ${message_id} • <t:${current_unix_timestamp}:f>\n**Author:** ${target_mention} (`${target_id}`)\n**Channel:** ${channel_mention}\n[Jump to message](${message_url})"
						),
						divider,
						text("**Before**\n>>> ${before_short}"),
						text("**After**\n>>> ${after_short}"),
						{
							$if: "attachment_urls",
							$then: text(
								"**Attachments**\n${attachment_urls_short|truncate:500}"
							)
						},
						{ $if: "has_reference", $then: divider },
						ReferenceText
					],
					15105570
				)
			],

			allowed_mentions: {
				parse: []
			}
		}
	},

	"logging.message_bulk_delete": {
		label: "Log Message Bulk Delete",
		type: "normal",
		variables: {
			...BulkMessageLogVariableDefinitions
		},
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"### Messages Deleted\n**Channel:** ${channel_mention}\n**Messages:** ${count}{{#if transcript_url}}\n**Transcript:** [View deleted messages](${transcript_url}){{/if}}\n-# Channel ID: ${channel_id} • <t:${current_unix_timestamp}:f>"
						)
					],
					15548997
				)
			],
			allowed_mentions: {
				parse: []
			}
		}
	},

	"logging.member_join": {
		label: "Log Member Join",
		type: "normal",
		variables: {
			...MemberLogVariableDefinitions
		},
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"### Member Joined\n**Member:** ${target_mention}{{#if account_created_timestamp}}\n**Account Created:** <t:${account_created_timestamp}:f> (<t:${account_created_timestamp}:R>){{/if}}{{#if joined_timestamp}}\n**Joined Server:** <t:${joined_timestamp}:f> (<t:${joined_timestamp}:R>){{/if}}{{#if member_roles}}\n**Roles:** ${member_roles}{{/if}}\n-# User ID: ${target_id} • <t:${current_unix_timestamp}:f>"
						)
					],
					5763719
				)
			],
			allowed_mentions: {
				parse: []
			}
		}
	},

	"logging.member_leave": {
		label: "Log Member Leave",
		type: "normal",
		variables: {
			...MemberLogVariableDefinitions
		},
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"### Member Left\n**Member:** ${target_mention}{{#if account_created_timestamp}}\n**Account Created:** <t:${account_created_timestamp}:f> (<t:${account_created_timestamp}:R>){{/if}}{{#if joined_timestamp}}\n**Joined Server:** <t:${joined_timestamp}:f> (<t:${joined_timestamp}:R>){{/if}}{{#if member_roles}}\n**Roles:** ${member_roles}{{/if}}\n-# User ID: ${target_id} • <t:${current_unix_timestamp}:f>"
						)
					],
					15548997
				)
			],
			allowed_mentions: {
				parse: []
			}
		}
	},

	"logging.member_update": {
		label: "Log Member Update",
		type: "normal",
		variables: {
			...MemberLogVariableDefinitions,
			...LogChangeVariableDefinitions
		},
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"### Member Updated\n${target_mention}\n\n${changes}\n-# User ID: ${target_id} • <t:${current_unix_timestamp}:f>"
						)
					],
					15105570
				)
			],
			allowed_mentions: {
				parse: []
			}
		}
	},

	"logging.channel_create": {
		label: "Log Channel Create",
		type: "normal",
		variables: {
			...LogEventVariableDefinitions,
			...LogTargetVariableDefinitions,
			...LogChannelVariableDefinitions,
			after: LogChangeVariableDefinitions.after,
			after_short: LogChangeVariableDefinitions.after_short
		},
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"### Channel Created\n**Channel:** ${target_mention}\n**Details:** ${after_short}\n-# Channel ID: ${target_id} • <t:${current_unix_timestamp}:f>"
						)
					],
					3447003
				)
			],
			allowed_mentions: {
				parse: []
			}
		}
	},

	"logging.channel_delete": {
		label: "Log Channel Delete",
		type: "normal",
		variables: {
			...LogEventVariableDefinitions,
			...LogTargetVariableDefinitions,
			...LogChannelVariableDefinitions,
			before: LogChangeVariableDefinitions.before,
			before_short: LogChangeVariableDefinitions.before_short
		},
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"### Channel Deleted\n**Channel:** ${target_name}\n**Details:** ${before_short}\n-# Channel ID: ${target_id} • <t:${current_unix_timestamp}:f>"
						)
					],
					15548997
				)
			],
			allowed_mentions: {
				parse: []
			}
		}
	},

	"logging.channel_update": {
		label: "Log Channel Update",
		type: "normal",
		variables: {
			...LogEventVariableDefinitions,
			...LogTargetVariableDefinitions,
			...LogChannelVariableDefinitions,
			...LogChangeVariableDefinitions
		},
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"### Channel Updated\n${target_mention}\n\n${changes}\n-# Channel ID: ${target_id} • <t:${current_unix_timestamp}:f>"
						)
					],
					15105570
				)
			],
			allowed_mentions: {
				parse: []
			}
		}
	},

	"logging.role_create": {
		label: "Log Role Create",
		type: "normal",
		variables: {
			...LogEventVariableDefinitions,
			...LogTargetVariableDefinitions,
			after: LogChangeVariableDefinitions.after,
			after_short: LogChangeVariableDefinitions.after_short
		},
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"### Role Created\n**Role:** ${target_mention}\n**Details:** ${after_short}\n-# Role ID: ${target_id} • <t:${current_unix_timestamp}:f>"
						)
					],
					3447003
				)
			],
			allowed_mentions: {
				parse: []
			}
		}
	},

	"logging.role_delete": {
		label: "Log Role Delete",
		type: "normal",
		variables: {
			...LogEventVariableDefinitions,
			...LogTargetVariableDefinitions,
			before: LogChangeVariableDefinitions.before,
			before_short: LogChangeVariableDefinitions.before_short
		},
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"### Role Deleted\n**Role:** ${target_name}\n**Details:** ${before_short}\n-# Role ID: ${target_id} • <t:${current_unix_timestamp}:f>"
						)
					],
					15548997
				)
			],
			allowed_mentions: {
				parse: []
			}
		}
	},

	"logging.role_update": {
		label: "Log Role Update",
		type: "normal",
		variables: {
			...LogEventVariableDefinitions,
			...LogTargetVariableDefinitions,
			...LogChangeVariableDefinitions
		},
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"### Role Updated\n${target_mention}\n\n${changes}\n-# Role ID: ${target_id} • <t:${current_unix_timestamp}:f>"
						)
					],
					15105570
				)
			],
			allowed_mentions: {
				parse: []
			}
		}
	}
});
