import type { ResponseTemplate, ResponseTemplateValue } from "../responses/Types.js";

import { ButtonStyle } from "@discordjs/core";

import { defineResponses } from "../responses/Define.js";
import {
	actionButton,
	card,
	CARD_FLAGS,
	divider,
	row,
	serverHeading,
	text,
	usage
} from "./Cards.js";
import { BanRequestVariableDefinitions } from "../responses/variables/BanRequests.js";
import { ReviewerMemberVariableDefinitions } from "../responses/variables/Members.js";
import {
	RequesterUserVariableDefinitions,
	TargetUserVariableDefinitions
} from "../responses/variables/Users.js";
import { InfractionVariableDefinitions } from "../responses/variables/Infractions.js";

/** Why a moderator may not have Repaint do something they couldn't do themselves. */
const PermissionReasonVariableDefinitions = {
	permission_reason: {
		type: "string",
		description: "What stops them doing it themselves, such as not being able to use /ban.",
		example: "you need the Ban Members permission"
	}
} as const;

const BanRequestIDVariableDefinitions = {
	ban_request_id: BanRequestVariableDefinitions.ban_request_id
};

const NotifyRoleVariableDefinitions = {
	ban_request_notify_role_mentions: {
		type: "string",
		description: "The role, @here and @everyone mentions configured for new ban requests.",
		example: "<@&123456789012345678> @here",
		nullable: true
	}
} as const;

/** The one button left on a ban request once it has been reviewed. */
const ReviewedBanRequestActions = [
	row([actionButton(ButtonStyle.Secondary, "User Info", "user.info", "${target_id}")])
] as const;

/**
 * Creates the card used throughout a ban request's review: who is to be banned, by whose request,
 * for how long, its status, and the buttons for this stage.
 *
 * @param title The card's heading.
 * @param status The status section's text.
 * @param actions The button rows for this stage, or none for a log.
 * @param accent The card's colour for this stage.
 * @returns The card.
 */
function createBanRequestCard(
	title: string,
	status: string,
	actions: readonly ResponseTemplateValue[],
	accent: ResponseTemplateValue
) {
	return card(
		[
			text(
				`# ${title}\n` +
					"-# ID: `${ban_request_id}`\n" +
					"**Target:** ${target_mention} (`${target_id}`)\n" +
					"**Requested By:** ${requester_mention} (`${requester_id}`)\n" +
					"**Duration:** {{#if ban_request_expires_timestamp}}Until <t:${ban_request_expires_timestamp}:F> (<t:${ban_request_expires_timestamp}:R>){{else}}Permanent{{/if}}" +
					"{{#if ban_request_reason}}\n**Reason:** ${ban_request_reason}{{/if}}"
			),
			divider,
			text(`## Status\n${status}`),
			...(actions.length ? [divider, ...actions] : [])
		],
		accent
	);
}

/** Variables available to every reviewed ban-request response. */
const ReviewedBanRequestVariableDefinitions = {
	...RequesterUserVariableDefinitions,
	...ReviewerMemberVariableDefinitions,
	...TargetUserVariableDefinitions,
	...BanRequestVariableDefinitions
};

/**
 * Creates the default webhook message for one ban-request review outcome.
 *
 * @param status The status section's text.
 * @param accent The card's colour for this outcome.
 * @returns The default reviewed ban-request response.
 */
function createReviewedBanRequestDefault(status: string, accent: number): ResponseTemplate {
	return {
		flags: CARD_FLAGS,
		components: [
			createBanRequestCard("Ban Request", status, ReviewedBanRequestActions, accent)
		],
		allowed_mentions: { parse: [] }
	};
}

/** Configurable responses used by ban-request submission and review. */
export const BanRequestResponseDefinitions = defineResponses({
	"ban_request.not_configured": {
		label: "Ban Request Not Configured",
		type: "error",
		variables: {
			...RequesterUserVariableDefinitions
		},
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Config Error**\nBan requests have not been configured in this server."
						)
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"ban_request.target_required": {
		label: "Ban Request Target Required",
		type: "error",
		variables: {
			...RequesterUserVariableDefinitions
		},
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Missing Argument**\nYou must provide a user for the ban request."
						),
						...usage
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"ban_request.target_not_found": {
		label: "Ban Request Target Not Found",
		type: "error",
		variables: {
			...RequesterUserVariableDefinitions
		},
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[text("**Invalid Argument**\nThe requested user could not be found.")],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"ban_request.self": {
		label: "Ban Request Self",
		type: "error",
		variables: {
			...RequesterUserVariableDefinitions,
			...TargetUserVariableDefinitions
		},
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Invalid Argument**\nYou cannot submit a ban request for yourself."
						)
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"ban_request.bot": {
		label: "Ban Request Bot",
		type: "error",
		variables: {
			...RequesterUserVariableDefinitions,
			...TargetUserVariableDefinitions
		},
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[text("**Invalid Argument**\nYou cannot submit a ban request for me.")],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"ban_request.immune": {
		label: "Ban Request Immune",
		type: "error",
		variables: {
			...RequesterUserVariableDefinitions,
			...TargetUserVariableDefinitions
		},
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Invalid Permissions**\n${target_mention} is immune to ban requests."
						)
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"ban_request.hierarchy": {
		label: "Ban Request Hierarchy",
		type: "error",
		variables: {
			...RequesterUserVariableDefinitions,
			...TargetUserVariableDefinitions
		},
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Invalid Permissions**\nYou cannot submit a ban request for ${target_mention} because their highest role is equal to or above yours."
						)
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"ban_request.already_banned": {
		label: "Ban Request Already Banned",
		type: "error",
		variables: {
			...RequesterUserVariableDefinitions,
			...TargetUserVariableDefinitions
		},
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[text("**Invalid Action**\n${target_mention} is already banned.")],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"ban_request.already_pending": {
		label: "Ban Request Already Pending",
		type: "error",
		variables: {
			...RequesterUserVariableDefinitions,
			...TargetUserVariableDefinitions,
			...BanRequestVariableDefinitions
		},
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Invalid Action**\nA ban request for ${target_mention} is already pending - ID `#${ban_request_id}`."
						)
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"ban_request.limit_reached": {
		label: "Ban Request Limit Reached",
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
							"**Limit Reached**\nThis server has ${open_limit} pending ban requests, the most it can have at once. Try again after some are reviewed."
						)
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"ban_request.reason_required": {
		label: "Ban Request Reason Required",
		type: "error",
		variables: {
			...RequesterUserVariableDefinitions,
			...TargetUserVariableDefinitions
		},
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Missing Argument**\nYou must provide a reason for the ban request."
						),
						...usage
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"ban_request.reason_too_long": {
		label: "Ban Request Reason Too Long",
		type: "error",
		variables: {
			...RequesterUserVariableDefinitions,
			...TargetUserVariableDefinitions
		},
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Invalid Argument**\nBan-request reasons cannot exceed 1,024 characters."
						)
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"ban_request.invalid_expiration": {
		label: "Ban Request Invalid Expiration",
		type: "error",
		variables: {
			...RequesterUserVariableDefinitions,
			...TargetUserVariableDefinitions
		},
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text("**Invalid Argument**\nThe requested ban duration is invalid."),
						...usage
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"ban_request.failed": {
		label: "Ban Request Failed",
		type: "error",
		variables: {
			...RequesterUserVariableDefinitions,
			...TargetUserVariableDefinitions,
			...BanRequestIDVariableDefinitions
		},
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Action Failed**\nFailed to submit the ban request. Please try again later."
						)
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"ban_request.submitted": {
		label: "Ban Request Submitted",
		type: "normal",
		variables: {
			...RequesterUserVariableDefinitions,
			...TargetUserVariableDefinitions,
			...BanRequestVariableDefinitions
		},
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"Successfully submitted a ban request for ${target_mention} - ID `#${ban_request_id}`."
						)
					],
					0x5865f2
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"ban_request.review": {
		label: "Ban Request Review",
		type: "normal",
		variables: {
			...RequesterUserVariableDefinitions,
			...TargetUserVariableDefinitions,
			...BanRequestVariableDefinitions,
			...NotifyRoleVariableDefinitions
		},
		default: {
			flags: CARD_FLAGS,
			components: [
				{
					$if: "ban_request_notify_role_mentions",
					$then: text("${ban_request_notify_role_mentions}")
				},
				createBanRequestCard(
					"New Ban Request",
					"Awaiting review. Requested <t:${ban_request_requested_timestamp}:R>.",
					[
						row([
							actionButton(
								ButtonStyle.Success,
								"Accept",
								"ban_request.accept",
								"${ban_request_id}"
							),
							actionButton(
								ButtonStyle.Danger,
								"Deny",
								"ban_request.deny",
								"${ban_request_id}"
							),
							actionButton(
								ButtonStyle.Primary,
								"Disregard",
								"ban_request.disregard",
								"${ban_request_id}"
							),
							actionButton(
								ButtonStyle.Secondary,
								"User Info",
								"user.info",
								"${target_id}"
							)
						])
					],
					0x5865f2
				)
			],
			allowed_mentions: { parse: ["roles"] }
		}
	},

	"ban_request.reminder": {
		label: "Ban Request Reminder",
		type: "normal",
		variables: {
			ban_request_pending_count: {
				type: "number",
				description: "How many ban requests are waiting for review.",
				example: 2
			},
			ban_request_oldest_id: {
				type: "number",
				description: "The ID of the ban request that has waited longest.",
				example: 42
			},
			ban_request_oldest_timestamp: {
				type: "number",
				description:
					"When the ban request that has waited longest was made, as a Unix timestamp.",
				example: 1_792_496_600
			},
			ban_request_oldest_url: {
				type: "string",
				description:
					"A link to the review message of the ban request that has waited longest.",
				example: "https://discord.com/channels/123/456/789",
				nullable: true
			},
			ban_request_oldest_target_id: {
				type: "string",
				description: "The ID of the user the oldest ban request would ban.",
				example: "123456789012345678"
			},
			ban_request_reminder_role_mentions: {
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
					$if: "ban_request_reminder_role_mentions",
					$then: text("${ban_request_reminder_role_mentions}")
				},
				card(
					[
						text(
							"## Ban requests waiting for review\n" +
								"**${ban_request_pending_count}** waiting. The oldest was requested <t:${ban_request_oldest_timestamp}:R> for <@${ban_request_oldest_target_id}> (`${ban_request_oldest_target_id}`)." +
								"{{#if ban_request_oldest_url}}\n[Jump to the oldest request](${ban_request_oldest_url}){{/if}}"
						)
					],
					0x5865f2
				)
			],
			allowed_mentions: { parse: ["roles"] }
		}
	},

	"ban_request.missing_discord_permission": {
		label: "Ban Request Missing Discord Permission",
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
							"**Invalid Permissions**\nYou can't accept ban requests, because ${permission_reason}."
						)
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"ban_request.close_missing_discord_permission": {
		label: "Ban Request Close Missing Discord Permission",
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
							"**Invalid Permissions**\nYou can't deny or disregard this ban request, because it lifts the target's timeout and ${permission_reason}."
						)
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"ban_request.review_permission_denied": {
		label: "Ban Request Review Permission Denied",
		type: "error",
		variables: {
			...ReviewerMemberVariableDefinitions,
			...BanRequestIDVariableDefinitions
		},
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Invalid Permissions**\nYou do not have permission to review ban requests."
						)
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"ban_request.not_found": {
		label: "Ban Request Not Found",
		type: "error",
		variables: {
			...ReviewerMemberVariableDefinitions,
			...BanRequestIDVariableDefinitions
		},
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Invalid Argument**\nBan request `#${ban_request_id}` could not be found."
						)
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"ban_request.review_reason_required": {
		label: "Ban Request Review Reason Required",
		type: "error",
		variables: {
			...ReviewerMemberVariableDefinitions,
			...BanRequestIDVariableDefinitions
		},
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Missing Argument**\nYou must provide a reason for denying this ban request."
						)
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"ban_request.already_resolved": {
		label: "Ban Request Already Resolved",
		type: "error",
		variables: {
			...ReviewerMemberVariableDefinitions,
			...TargetUserVariableDefinitions,
			...BanRequestVariableDefinitions
		},
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Invalid Action**\nBan request `#${ban_request_id}` has already been ${ban_request_status}{{#if ban_request_resolved_timestamp}} on <t:${ban_request_resolved_timestamp}:F>{{/if}}."
						)
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"ban_request.accept_failed": {
		label: "Ban Request Accept Failed",
		type: "error",
		variables: {
			...ReviewerMemberVariableDefinitions,
			...TargetUserVariableDefinitions,
			...BanRequestVariableDefinitions
		},
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Action Failed**\nFailed to ban ${target_mention}. Ensure I have the correct permissions and role hierarchy."
						)
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"ban_request.accepted": {
		label: "Ban Request Accepted",
		type: "normal",
		variables: {
			...ReviewerMemberVariableDefinitions,
			...TargetUserVariableDefinitions,
			...BanRequestVariableDefinitions,
			...InfractionVariableDefinitions
		},
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"Accepted the ban request for ${target_mention} - ID `#${ban_request_id}`."
						)
					],
					0x57f287
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"ban_request.denied": {
		label: "Ban Request Denied",
		type: "normal",
		variables: {
			...ReviewerMemberVariableDefinitions,
			...TargetUserVariableDefinitions,
			...BanRequestVariableDefinitions
		},
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"Denied the ban request for ${target_mention} - ID `#${ban_request_id}`."
						)
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"ban_request.disregarded": {
		label: "Ban Request Disregarded",
		type: "normal",
		variables: {
			...ReviewerMemberVariableDefinitions,
			...TargetUserVariableDefinitions,
			...BanRequestVariableDefinitions
		},
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"Disregarded the ban request for ${target_mention} - ID `#${ban_request_id}`."
						)
					],
					0x5865f2
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"ban_request.target_notify": {
		label: "Ban Request Target Notify",
		type: "normal",
		variables: {
			...RequesterUserVariableDefinitions,
			...ReviewerMemberVariableDefinitions,
			...TargetUserVariableDefinitions,
			...BanRequestVariableDefinitions,
			...InfractionVariableDefinitions
		},
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						serverHeading("You've been banned"),
						divider,
						text(
							"{{#if ban_request_reason}}**Reason:** ${ban_request_reason}\n{{/if}}{{#if infraction_expires_timestamp}}**Expiration:** <t:${infraction_expires_timestamp}> (<t:${infraction_expires_timestamp}:R>)\n{{/if}}-# Infraction ID: ${infraction_id} • <t:${infraction_created_timestamp}:f>"
						)
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"ban_request.requester_notify": {
		label: "Ban Request Requester Notify",
		type: "normal",
		variables: {
			...RequesterUserVariableDefinitions,
			...ReviewerMemberVariableDefinitions,
			...TargetUserVariableDefinitions,
			...BanRequestVariableDefinitions
		},
		default: {
			content: "${requester_mention}, your ban request for ${target_mention} was ${ban_request_review_action|lower}{{#if ban_request_review_reason}} - ${ban_request_review_reason}{{/if}}.",
			allowed_mentions: { users: ["${requester_id}"] }
		}
	},

	"ban_request.reviewed_accepted": {
		label: "Ban Request Reviewed Accepted",
		type: "normal",
		variables: ReviewedBanRequestVariableDefinitions,
		default: createReviewedBanRequestDefault(
			"Accepted by ${reviewer_mention} <t:${ban_request_resolved_timestamp}:R>." +
				"{{#if ban_request_review_reason}}\n**Reason:** ${ban_request_review_reason}{{/if}}" +
				"{{#if ban_request_infraction_id}}\n-# Infraction #${ban_request_infraction_id}{{/if}}",
			0x57f287
		)
	},

	"ban_request.reviewed_denied": {
		label: "Ban Request Reviewed Denied",
		type: "normal",
		variables: ReviewedBanRequestVariableDefinitions,
		default: createReviewedBanRequestDefault(
			"Denied by ${reviewer_mention} <t:${ban_request_resolved_timestamp}:R>." +
				"{{#if ban_request_review_reason}}\n**Reason:** ${ban_request_review_reason}{{/if}}",
			0xed4245
		)
	},

	"ban_request.reviewed_disregarded": {
		label: "Ban Request Reviewed Disregarded",
		type: "normal",
		variables: ReviewedBanRequestVariableDefinitions,
		default: createReviewedBanRequestDefault(
			"Disregarded by ${reviewer_mention} <t:${ban_request_resolved_timestamp}:R>." +
				"{{#if ban_request_review_reason}}\n**Reason:** ${ban_request_review_reason}{{/if}}",
			0x80848e
		)
	},

	"logging.ban_request_reviewed": {
		label: "Ban Request Reviewed Log",
		type: "normal",
		variables: ReviewedBanRequestVariableDefinitions,
		default: {
			flags: CARD_FLAGS,
			components: [
				createBanRequestCard(
					"Ban Request ${ban_request_review_action}",
					"${ban_request_review_action} by ${reviewer_mention} (`${reviewer_id}`) <t:${ban_request_resolved_timestamp}:R>." +
						"{{#if ban_request_review_reason}}\n**Reason:** ${ban_request_review_reason}{{/if}}" +
						"{{#if ban_request_infraction_id}}\n-# Infraction #${ban_request_infraction_id}{{/if}}",
					[],
					{
						$if: "ban_request_is_denied",
						$then: 0xed4245,
						$else: {
							$if: "ban_request_is_disregarded",
							$then: 0x80848e,
							$else: 0x57f287
						}
					}
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"ban_request.auto_resolved": {
		label: "Ban Request Auto Resolved",
		type: "normal",
		variables: {
			...RequesterUserVariableDefinitions,
			...TargetUserVariableDefinitions,
			...BanRequestVariableDefinitions
		},
		default: {
			flags: CARD_FLAGS,
			components: [
				createBanRequestCard(
					"Ban Request",
					"Resolved <t:${ban_request_resolved_timestamp}:R>, as the target was banned outside this request.",
					ReviewedBanRequestActions,
					0x57f287
				)
			],
			allowed_mentions: { parse: [] }
		}
	}
});
