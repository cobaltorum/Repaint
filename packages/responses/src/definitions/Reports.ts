import type { ResponseTemplateValue } from "../responses/Types.js";

import { ButtonStyle, ComponentType, MessageFlags } from "@discordjs/core";

import { defineResponses } from "../responses/Define.js";
import { actionButton, card, CARD_FLAGS, divider, row, text, usage } from "./Cards.js";
import { MessageReportVariableDefinitions } from "../responses/variables/MessageReports.js";
import { ReviewerMemberVariableDefinitions } from "../responses/variables/Members.js";
import {
	RequesterUserVariableDefinitions,
	TargetUserVariableDefinitions
} from "../responses/variables/Users.js";

/** Why a moderator may not have Repaint do something they couldn't do themselves. */
const PermissionReasonVariableDefinitions = {
	permission_reason: {
		type: "string",
		description: "What stops them doing it themselves, such as not being able to use /ban.",
		example: "you need the Ban Members permission"
	}
} as const;

const ReportIDVariableDefinitions = {
	message_report_id: MessageReportVariableDefinitions.message_report_id
};

/** Variables describing a member's block from reporting. */
const ReportBlockVariableDefinitions = {
	message_report_block_until: {
		type: "number",
		description: "When the block ends, as a Unix timestamp, or null when it has no end.",
		example: 1_792_496_600,
		nullable: true
	}
} as const;

const ReportNotificationVariableDefinitions = {
	message_report_notify_role_mentions: {
		type: "string",
		description: "The role, @here and @everyone mentions configured for new reports.",
		example: "<@&123456789012345678> @here",
		nullable: true
	}
} as const;

const ReportSearchVariableDefinitions = {
	message_report_search_results: {
		type: "string",
		description: "The formatted reports displayed on the current search page.",
		example: "**#123** against <@456> - [Open report](https://discord.com/channels/...)"
	},
	message_report_search_target_id: {
		type: "string",
		description: "The user ID used to filter report results.",
		example: "123456789012345678",
		nullable: true
	},
	message_report_search_page: {
		type: "number",
		description: "The current report-search page.",
		example: 1
	},
	message_report_search_total_pages: {
		type: "number",
		description: "The total number of report-search pages.",
		example: 4
	},
	message_report_search_total_results: {
		type: "number",
		description: "The total number of matching pending reports.",
		example: 18
	},
	message_report_search_controller_id: {
		type: "string",
		description: "The Discord ID of the member controlling the search.",
		example: "123456789012345678"
	},
	message_report_search_has_pagination: {
		type: "boolean",
		description: "Whether the search contains more than one page.",
		example: true
	},
	message_report_search_is_first_page: {
		type: "boolean",
		description: "Whether the current page is the first page.",
		example: true
	},
	message_report_search_is_last_page: {
		type: "boolean",
		description: "Whether the current page is the last page.",
		example: false
	}
} as const;

const ReportLeaderboardVariableDefinitions = {
	message_report_leaderboard_title: {
		type: "string",
		description: "The human-readable report leaderboard title.",
		example: "Most Accurate Reporters"
	},
	message_report_leaderboard_entries: {
		type: "string",
		description: "The formatted report leaderboard entries.",
		example: "1. <@123456789012345678> - **12** reports"
	}
} as const;

const ReportDeletionVariableDefinitions = {
	message_report_deleted_message_id: {
		type: "string",
		description: "The Discord ID of the message selected for deletion.",
		example: "123456789012345678"
	},
	message_report_deleted_channel_id: {
		type: "string",
		description: "The Discord ID of the channel containing the selected message.",
		example: "123456789012345678"
	},
	message_report_deleted_message_kind: {
		type: "string",
		description: "Whether the selected message is the original or its reference.",
		example: "original"
	}
} as const;

/** The buttons and dropdown on a report that is waiting for review. */
const PendingReportActions = [
	row([
		actionButton(ButtonStyle.Success, "Resolve", "report.resolve", "${message_report_id}"),
		actionButton(
			ButtonStyle.Primary,
			"Disregard",
			"report.disregard",
			"${message_report_id}"
		),
		actionButton(ButtonStyle.Secondary, "User Info", "user.info", "${target_id}"),
		{
			$if: "message_report_can_delete_message",
			$then: actionButton(
				ButtonStyle.Danger,
				"Delete Message",
				"report.delete_message",
				"${message_report_id}"
			)
		}
	]),
	row([
		{
			type: ComponentType.StringSelect,
			custom_id: "message-report-more",
			placeholder: "More actions",
			options: [
				{
					$if: "message_report_can_delete_reference",
					$then: {
						label: "Delete Replied-To Message",
						description: "Delete the message the reported message replied to.",
						$action: "report.delete_reference",
						$target: "${message_report_id}"
					}
				},
				{
					label: "Warn User",
					description: "Create a warning for the reported user.",
					$action: "report.warn",
					$target: "${message_report_id}"
				},
				{
					label: "Mute User",
					description: "Temporarily mute the reported user.",
					$action: "report.mute",
					$target: "${message_report_id}"
				},
				{
					label: "Kick User",
					description: "Remove the reported user from the server.",
					$action: "report.kick",
					$target: "${message_report_id}"
				},
				{
					label: "Ban User",
					description: "Ban the reported user from the server.",
					$action: "report.ban",
					$target: "${message_report_id}"
				}
			]
		}
	])
] as const;

/** The one button left on a report once it has been reviewed. */
const ReviewedReportActions = [
	row([actionButton(ButtonStyle.Secondary, "User Info", "user.info", "${target_id}")])
] as const;

/** Notes about deleted messages, shown under a reviewed report's status. */
const ReportDeletionNotes =
	"{{#if message_report_message_deleter}}\n-# Message deleted by ${message_report_message_deleter}{{/if}}" +
	"{{#if message_report_reference_deleter}}\n-# Replied-to message deleted by ${message_report_reference_deleter}{{/if}}";

/** Who closed a logged report, when, and why when Repaint did. */
const ReviewedLogStatus =
	"${message_report_review_action} by ${reviewer_mention} (`${reviewer_id}`) <t:${message_report_resolved_timestamp}:R>" +
	"{{#if message_report_closed_by_deletion}}, as its message was deleted{{/if}}" +
	"{{#if message_report_closed_by_ban}}, as its author was banned{{/if}}.";

/**
 * Creates the card used throughout a report's review: the report's details, the message, its
 * status, and the buttons for this stage.
 *
 * @param title The card's heading.
 * @param status The status section's text.
 * @param actions The button rows for this stage, or none for a log.
 * @param accent The card's colour for this stage.
 * @returns The card.
 */
function createReportCard(
	title: string,
	status: string,
	actions: readonly ResponseTemplateValue[],
	accent: ResponseTemplateValue
) {
	return card(
		[
			text(
				`# ${title}\n` +
					"-# ID: `${message_report_id}`\n" +
					"{{#if message_report_reason}}**Reason:** ${message_report_reason|truncate:300}\n{{/if}}" +
					"**Reported By:** ${message_report_reporter_mentions|truncate:300}\n" +
					"**Message Author:** ${target_mention} (`${target_id}`)"
			),
			text(
				">>> [Jump to message](${message_report_message_url})\n${message_report_message_display}"
			),
			{
				$if: "message_report_message_edited",
				$then: text(
					"**Latest edit** <t:${message_report_edited_timestamp}:R>\n>>> ${message_report_edited_content}"
				)
			},
			{
				$if: "message_report_reference_id",
				$then: text(
					"**In reply to**{{#if message_report_reference_author_id}} <@${message_report_reference_author_id}> (`${message_report_reference_author_id}`){{/if}}\n" +
						">>> [Jump to message](${message_report_reference_url})\n${message_report_reference_display}"
				)
			},
			divider,
			text(`## Status\n${status}`),
			...(actions.length ? [divider, ...actions] : [])
		],
		accent
	);
}

/**
 * Creates the default webhook body for a completed report.
 *
 * @param status The status section's text.
 * @param accent The card's colour for this outcome.
 * @returns The configurable reviewed-report template.
 */
function createReviewedReportDefault(status: string, accent: number) {
	return {
		flags: CARD_FLAGS,
		components: [
			createReportCard(
				"Message Report",
				status + ReportDeletionNotes,
				ReviewedReportActions,
				accent
			)
		],
		allowed_mentions: { parse: [] }
	};
}

const ReviewVariables = {
	...TargetUserVariableDefinitions,
	...ReviewerMemberVariableDefinitions,
	...MessageReportVariableDefinitions
};

/** Configurable responses used by message-report submission, management, and review. */
export const MessageReportResponseDefinitions = defineResponses({
	"message_report.close_offer": {
		label: "Message Report Close Offer",
		type: "normal",
		variables: {
			message_report_id: MessageReportVariableDefinitions.message_report_id
		},
		default: {
			flags: CARD_FLAGS | MessageFlags.Ephemeral,
			components: [
				text("Resolve the report too, or keep it open?"),
				row([
					actionButton(
						ButtonStyle.Success,
						"Resolve report",
						"report.resolve",
						"${message_report_id}"
					),
					actionButton(ButtonStyle.Secondary, "Keep open", "message.dismiss", "")
				])
			],
			allowed_mentions: { parse: [] }
		}
	},

	"message_report.not_configured": {
		label: "Message Report Not Configured",
		type: "error",
		variables: RequesterUserVariableDefinitions,
		default: {
			flags: CARD_FLAGS | MessageFlags.Ephemeral,
			components: [
				card(
					[
						text(
							"**Config Error**\nMessage reports are not configured in this server."
						)
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"message_report.self": {
		label: "Message Report Self",
		type: "error",
		variables: { ...RequesterUserVariableDefinitions, ...TargetUserVariableDefinitions },
		default: {
			flags: CARD_FLAGS | MessageFlags.Ephemeral,
			components: [
				card(
					[text("**Invalid Argument**\nYou cannot report your own message.")],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"message_report.reporter_blacklisted": {
		label: "Message Report Reporter Blacklisted",
		type: "error",
		variables: { ...RequesterUserVariableDefinitions, ...ReportBlockVariableDefinitions },
		default: {
			flags: CARD_FLAGS | MessageFlags.Ephemeral,
			components: [
				card(
					[
						text(
							"**Invalid Permissions**\nYou cannot use the report system in this server{{#if message_report_block_until}} until <t:${message_report_block_until}:f>{{/if}}."
						)
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"message_report.invalid_message": {
		label: "Message Report Invalid Message",
		type: "error",
		variables: RequesterUserVariableDefinitions,
		default: {
			flags: CARD_FLAGS | MessageFlags.Ephemeral,
			components: [
				card([text("**Invalid Argument**\nThat message cannot be reported.")], 0xed4245)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"message_report.automated_message": {
		label: "Message Report Automated Message",
		type: "error",
		variables: { ...RequesterUserVariableDefinitions, ...TargetUserVariableDefinitions },
		default: {
			flags: CARD_FLAGS | MessageFlags.Ephemeral,
			components: [
				card(
					[
						text(
							"**Invalid Argument**\nBot, webhook, and system messages cannot be reported."
						)
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"message_report.member_required": {
		label: "Message Report Member Required",
		type: "error",
		variables: { ...RequesterUserVariableDefinitions, ...TargetUserVariableDefinitions },
		default: {
			flags: CARD_FLAGS | MessageFlags.Ephemeral,
			components: [
				card(
					[
						text(
							"**Invalid Action**\nThat message's author is no longer in this server."
						)
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"message_report.immune": {
		label: "Message Report Immune",
		type: "error",
		variables: { ...RequesterUserVariableDefinitions, ...TargetUserVariableDefinitions },
		default: {
			flags: CARD_FLAGS | MessageFlags.Ephemeral,
			components: [
				card(
					[
						text(
							"**Invalid Permissions**\nYou cannot report messages from that member."
						)
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"message_report.limit_reached": {
		label: "Message Report Limit Reached",
		type: "error",
		variables: {
			...RequesterUserVariableDefinitions,
			...TargetUserVariableDefinitions,
			open_limit: {
				type: "number",
				description: "How many can be open at once on this server's plan.",
				example: 20
			}
		},
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Limit Reached**\nThis server has too many open reports. Try again after moderators review some."
						)
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"message_report.reason_required": {
		label: "Message Report Reason Required",
		type: "error",
		variables: { ...RequesterUserVariableDefinitions, ...TargetUserVariableDefinitions },
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[text("**Missing Argument**\nYou must provide a reason for this report.")],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"message_report.reason_too_long": {
		label: "Message Report Reason Too Long",
		type: "error",
		variables: { ...RequesterUserVariableDefinitions, ...TargetUserVariableDefinitions },
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Invalid Argument**\nReport reasons cannot exceed 1,024 characters."
						)
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"message_report.already_reported": {
		label: "Message Report Already Reported",
		type: "error",
		variables: {
			...RequesterUserVariableDefinitions,
			...TargetUserVariableDefinitions,
			...MessageReportVariableDefinitions
		},
		default: {
			flags: CARD_FLAGS | MessageFlags.Ephemeral,
			components: [
				card(
					[text("**Invalid Action**\nYou have already reported this message.")],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"message_report.submission_failed": {
		label: "Message Report Submission Failed",
		type: "error",
		variables: {
			...RequesterUserVariableDefinitions,
			...TargetUserVariableDefinitions,
			...ReportIDVariableDefinitions
		},
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Action Failed**\nThe report could not be submitted. Report ID: `${message_report_id}`."
						)
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"message_report.submitted": {
		label: "Message Report Submitted",
		type: "normal",
		variables: {
			...RequesterUserVariableDefinitions,
			...TargetUserVariableDefinitions,
			...MessageReportVariableDefinitions
		},
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"Successfully reported ${target_mention}'s message. Thank you for your report!"
						)
					],
					0x57f287
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"message_report.review": {
		label: "Message Report Review",
		type: "normal",
		variables: {
			...TargetUserVariableDefinitions,
			...MessageReportVariableDefinitions,
			...ReportNotificationVariableDefinitions
		},
		default: {
			flags: CARD_FLAGS,
			components: [
				{
					$if: "message_report_notify_role_mentions",
					$then: text("${message_report_notify_role_mentions}")
				},
				createReportCard(
					"New Message Report",
					"{{#if message_report_message_deleted_by_moderator && message_report_message_deleted_by}}Being handled by <@${message_report_message_deleted_by}>, who deleted the message.{{else}}Awaiting review.{{#if message_report_message_deleter}}\n-# Message deleted by ${message_report_message_deleter}{{/if}}{{/if}}" +
						"{{#if message_report_reference_deleter}}\n-# Replied-to message deleted by ${message_report_reference_deleter}{{/if}}" +
						"{{#if message_report_auto_disregard_timestamp}}\n-# Disregarded automatically <t:${message_report_auto_disregard_timestamp}:R> unless someone reviews it first.{{/if}}",
					PendingReportActions,
					0x3498db
				)
			],
			allowed_mentions: { parse: ["roles", "everyone"] }
		}
	},

	"message_report.reminder": {
		label: "Message Report Reminder",
		type: "normal",
		variables: {
			message_report_pending_count: {
				type: "number",
				description: "How many reports are waiting for review.",
				example: 3
			},
			message_report_oldest_id: {
				type: "number",
				description: "The ID of the report that has waited longest.",
				example: 42
			},
			message_report_oldest_timestamp: {
				type: "number",
				description:
					"When the report that has waited longest was made, as a Unix timestamp.",
				example: 1_792_496_600
			},
			message_report_oldest_url: {
				type: "string",
				description:
					"A link to the review message of the report that has waited longest.",
				example: "https://discord.com/channels/123/456/789",
				nullable: true
			},
			message_report_oldest_target_id: {
				type: "string",
				description: "The ID of the member whose message the oldest report is about.",
				example: "123456789012345678"
			},
			message_report_reminder_role_mentions: {
				type: "string",
				description: "Mentions of the roles the reminder notifies.",
				example: "<@&123456789012345678>",
				nullable: true
			}
		},
		default: {
			flags: CARD_FLAGS,
			components: [
				{
					$if: "message_report_reminder_role_mentions",
					$then: text("${message_report_reminder_role_mentions}")
				},
				card(
					[
						text(
							"## Reports waiting for review\n" +
								"**${message_report_pending_count}** waiting. The oldest was reported <t:${message_report_oldest_timestamp}:R> about <@${message_report_oldest_target_id}> (`${message_report_oldest_target_id}`)." +
								"{{#if message_report_oldest_url}}\n[Jump to the oldest report](${message_report_oldest_url}){{/if}}"
						)
					],
					0x3498db
				)
			],
			allowed_mentions: { parse: ["roles"] }
		}
	},

	"message_report.review_permission_denied": {
		label: "Message Report Review Permission Denied",
		type: "error",
		variables: { ...ReviewerMemberVariableDefinitions, ...ReportIDVariableDefinitions },
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Invalid Permissions**\nYou do not have permission to review this report."
						)
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"message_report.missing_discord_permission": {
		label: "Message Report Missing Discord Permission",
		type: "error",
		variables: {
			...ReviewerMemberVariableDefinitions,
			...PermissionReasonVariableDefinitions
		},
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Invalid Permissions**\nYou can't do that from a report, because ${permission_reason}."
						)
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"message_report.management_permission_denied": {
		label: "Message Report Management Permission Denied",
		type: "error",
		variables: ReviewerMemberVariableDefinitions,
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Invalid Permissions**\nYou do not have permission to manage message reports."
						)
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"message_report.action_target_unavailable": {
		label: "Message Report Action Target Unavailable",
		type: "error",
		variables: ReviewVariables,
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Invalid Action**\n${target_mention} is no longer a member of this server and cannot receive that punishment."
						)
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"message_report.not_found": {
		label: "Message Report Not Found",
		type: "error",
		variables: { ...ReviewerMemberVariableDefinitions, ...ReportIDVariableDefinitions },
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Invalid Argument**\nReport `${message_report_id}` could not be found."
						)
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"message_report.already_resolved": {
		label: "Message Report Already Resolved",
		type: "error",
		variables: ReviewVariables,
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Invalid Action**\nThis report has already been ${message_report_status|lower}."
						)
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"message_report.resolved": {
		label: "Message Report Resolved",
		type: "normal",
		variables: ReviewVariables,
		default: {
			flags: CARD_FLAGS,
			components: [
				card([text("Successfully resolved report `${message_report_id}`.")], 0x57f287)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"message_report.disregarded": {
		label: "Message Report Disregarded",
		type: "normal",
		variables: ReviewVariables,
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[text("Successfully disregarded report `${message_report_id}`.")],
					0x5865f2
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"message_report.reviewed_resolved": {
		label: "Message Report Reviewed Resolved",
		type: "normal",
		variables: ReviewVariables,
		default: createReviewedReportDefault(
			"Resolved by ${reviewer_mention} <t:${message_report_resolved_timestamp}:R>.",
			0x57f287
		)
	},

	"message_report.reviewed_disregarded": {
		label: "Message Report Reviewed Disregarded",
		type: "normal",
		variables: ReviewVariables,
		default: createReviewedReportDefault(
			"Disregarded by ${reviewer_mention} <t:${message_report_resolved_timestamp}:R>.",
			0x5865f2
		)
	},

	"message_report.reviewed_auto_resolved": {
		label: "Message Report Reviewed Auto Resolved",
		type: "normal",
		variables: ReviewVariables,
		default: createReviewedReportDefault(
			"Resolved automatically <t:${message_report_resolved_timestamp}:R>" +
				"{{#if message_report_closed_by_deletion}}, as its message was deleted{{/if}}" +
				"{{#if message_report_closed_by_ban}}, as its author was banned{{/if}}.",
			0x57f287
		)
	},

	"message_report.reviewed_auto_disregarded": {
		label: "Message Report Reviewed Auto Disregarded",
		type: "normal",
		variables: ReviewVariables,
		default: createReviewedReportDefault(
			"Disregarded automatically <t:${message_report_resolved_timestamp}:R>, " +
				"{{#if message_report_closed_by_deletion}}as its message was deleted{{else}}as nobody reviewed it in time{{/if}}.",
			0x80848e
		)
	},

	"logging.report_reviewed": {
		label: "Report Reviewed Log",
		type: "normal",
		variables: ReviewVariables,
		default: {
			flags: CARD_FLAGS,
			components: [
				createReportCard(
					"Message Report ${message_report_review_action}",
					ReviewedLogStatus + ReportDeletionNotes,
					[],
					{
						$if: 'message_report_status == "Resolved"',
						$then: 0x57f287,
						$else: {
							$if: 'message_report_status == "AutoResolved"',
							$then: 0x57f287,
							$else: 0x5865f2
						}
					}
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"message_report.bot_delete_permission_denied": {
		label: "Message Report Bot Delete Permission Denied",
		type: "error",
		variables: { ...ReviewerMemberVariableDefinitions, ...ReportDeletionVariableDefinitions },
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Invalid Permissions**\nRepaint cannot manage messages in <#${message_report_deleted_channel_id}>."
						)
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"message_report.delete_failed": {
		label: "Message Report Delete Failed",
		type: "error",
		variables: { ...ReviewerMemberVariableDefinitions, ...ReportDeletionVariableDefinitions },
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Action Failed**\nFailed to delete `${message_report_deleted_message_id}` in <#${message_report_deleted_channel_id}>."
						)
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"message_report.already_deleted": {
		label: "Message Report Message Already Deleted",
		type: "error",
		variables: { ...ReviewerMemberVariableDefinitions, ...ReportDeletionVariableDefinitions },
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Action Failed**\nThe ${message_report_deleted_message_kind} message in <#${message_report_deleted_channel_id}> has already been deleted."
						)
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"message_report.deleted": {
		label: "Message Report Deleted",
		type: "normal",
		variables: { ...ReviewerMemberVariableDefinitions, ...ReportDeletionVariableDefinitions },
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"Successfully deleted the ${message_report_deleted_message_kind} message in <#${message_report_deleted_channel_id}>."
						)
					],
					0x57f287
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"message_report.pagination_denied": {
		label: "Message Report Pagination Denied",
		type: "error",
		variables: ReviewerMemberVariableDefinitions,
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Invalid Permissions**\nOnly the member who opened this search can use its controls."
						)
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"message_report.search_empty": {
		label: "Message Report Search Empty",
		type: "normal",
		variables: {
			...ReviewerMemberVariableDefinitions,
			message_report_search_target_id:
				ReportSearchVariableDefinitions.message_report_search_target_id
		},
		default: {
			flags: CARD_FLAGS,
			components: [
				card([text("No pending message reports matched this search.")], 0x23272a)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"message_report.search_results": {
		label: "Message Report Search Results",
		type: "normal",
		variables: { ...ReviewerMemberVariableDefinitions, ...ReportSearchVariableDefinitions },
		default: {
			flags: CARD_FLAGS,
			components: [
				card([
					text(
						"# Pending Message Reports{{#if message_report_search_target_id}} for <@${message_report_search_target_id}>{{/if}}\n" +
							"-# ${message_report_search_total_results} reports, page ${message_report_search_page} of ${message_report_search_total_pages}"
					),
					divider,
					text("${message_report_search_results}")
				]),
				{
					$if: "message_report_search_has_pagination",
					$then: {
						type: ComponentType.ActionRow,
						components: [
							{
								type: ComponentType.Button,
								style: ButtonStyle.Primary,
								label: "«",
								custom_id:
									"message-report-search:first:${message_report_search_controller_id}:${message_report_search_target_id}:${message_report_search_page}",
								disabled: {
									$if: "message_report_search_is_first_page",
									$then: true,
									$else: false
								}
							},
							{
								type: ComponentType.Button,
								style: ButtonStyle.Primary,
								label: "←",
								custom_id:
									"message-report-search:previous:${message_report_search_controller_id}:${message_report_search_target_id}:${message_report_search_page}",
								disabled: {
									$if: "message_report_search_is_first_page",
									$then: true,
									$else: false
								}
							},
							{
								type: ComponentType.Button,
								style: ButtonStyle.Secondary,
								label: "${message_report_search_page} / ${message_report_search_total_pages}",
								custom_id:
									"message-report-search:page:${message_report_search_controller_id}:${message_report_search_target_id}:${message_report_search_page}",
								disabled: true
							},
							{
								type: ComponentType.Button,
								style: ButtonStyle.Primary,
								label: "→",
								custom_id:
									"message-report-search:next:${message_report_search_controller_id}:${message_report_search_target_id}:${message_report_search_page}",
								disabled: {
									$if: "message_report_search_is_last_page",
									$then: true,
									$else: false
								}
							},
							{
								type: ComponentType.Button,
								style: ButtonStyle.Primary,
								label: "»",
								custom_id:
									"message-report-search:last:${message_report_search_controller_id}:${message_report_search_target_id}:${message_report_search_page}",
								disabled: {
									$if: "message_report_search_is_last_page",
									$then: true,
									$else: false
								}
							}
						]
					}
				}
			],
			allowed_mentions: { parse: [] }
		}
	},

	"message_report.target_not_found": {
		label: "Message Report Target Not Found",
		type: "error",
		variables: ReviewerMemberVariableDefinitions,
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

	"message_report.blacklist_self": {
		label: "Message Report Blacklist Self",
		type: "error",
		variables: { ...ReviewerMemberVariableDefinitions, ...TargetUserVariableDefinitions },
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Invalid Argument**\nYou cannot blacklist yourself from the report system."
						)
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"message_report.already_blacklisted": {
		label: "Message Report Already Blacklisted",
		type: "error",
		variables: { ...ReviewerMemberVariableDefinitions, ...TargetUserVariableDefinitions },
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Invalid Action**\n${target_mention} is already blacklisted from reports."
						)
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"message_report.blacklisted": {
		label: "Message Report Blacklisted",
		type: "normal",
		variables: {
			...ReviewerMemberVariableDefinitions,
			...TargetUserVariableDefinitions,
			...ReportBlockVariableDefinitions
		},
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"Successfully blacklisted ${target_mention} from reports{{#if message_report_block_until}} until <t:${message_report_block_until}:f>{{/if}}."
						)
					],
					0x57f287
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"message_report.invalid_blacklist_duration": {
		label: "Message Report Invalid Blacklist Duration",
		type: "error",
		variables: { ...ReviewerMemberVariableDefinitions, ...TargetUserVariableDefinitions },
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Invalid Argument**\nThe duration is invalid. Provide a duration between 1 minute and 1 year, or leave it empty."
						)
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"message_report.not_blacklisted": {
		label: "Message Report Not Blacklisted",
		type: "error",
		variables: { ...ReviewerMemberVariableDefinitions, ...TargetUserVariableDefinitions },
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Invalid Action**\n${target_mention} is not blacklisted from reports."
						)
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"message_report.unblacklisted": {
		label: "Message Report Unblacklisted",
		type: "normal",
		variables: { ...ReviewerMemberVariableDefinitions, ...TargetUserVariableDefinitions },
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"Successfully removed ${target_mention} from the report blacklist."
						)
					],
					0x57f287
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"message_report.invalid_leaderboard": {
		label: "Message Report Invalid Leaderboard",
		type: "error",
		variables: ReviewerMemberVariableDefinitions,
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Invalid Argument**\nChoose the `accuracy`, `activity`, or `reported` leaderboard."
						),
						...usage
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"message_report.leaderboard_empty": {
		label: "Message Report Leaderboard Empty",
		type: "normal",
		variables: {
			...ReviewerMemberVariableDefinitions,
			...ReportLeaderboardVariableDefinitions
		},
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"There is not enough report data to show ${message_report_leaderboard_title|lower}."
						)
					],
					0x23272a
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"message_report.leaderboard": {
		label: "Message Report Leaderboard",
		type: "normal",
		variables: {
			...ReviewerMemberVariableDefinitions,
			...ReportLeaderboardVariableDefinitions
		},
		default: {
			flags: CARD_FLAGS,
			components: [
				card([
					text("# ${message_report_leaderboard_title}"),
					divider,
					text("${message_report_leaderboard_entries}")
				])
			],
			allowed_mentions: { parse: [] }
		}
	}
});
