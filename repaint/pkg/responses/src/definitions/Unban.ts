import { ComponentType } from "@discordjs/core";
import { defineResponses } from "../responses/Define.js";
import { card, CARD_FLAGS, divider, heading, text, usage } from "./Cards.js";
import { InfractionEvidenceVariableDefinitions } from "../responses/variables/Evidence.js";

import { ExecutorMemberVariableDefinitions } from "../responses/variables/Members.js";
import { InfractionVariableDefinitions } from "../responses/variables/Infractions.js";
import { TargetUserVariableDefinitions } from "../responses/variables/Users.js";

/** Configurable responses used by the unban command. */
export const UnbanResponseDefinitions = defineResponses({
	"unban.target_required": {
		label: "Unban Target Required",
		type: "error",
		variables: {
			...ExecutorMemberVariableDefinitions
		},
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text("**Missing Argument**\nYou must provide a user to unban."),
						...usage
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"unban.target_not_found": {
		label: "Unban Target Not Found",
		type: "error",
		variables: {
			...ExecutorMemberVariableDefinitions
		},
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[text("**Invalid Argument**\nThe user to unban could not be found.")],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"unban.not_banned": {
		label: "Unban Not Banned",
		type: "error",
		variables: {
			...ExecutorMemberVariableDefinitions,
			...TargetUserVariableDefinitions
		},
		default: {
			flags: CARD_FLAGS,
			components: [
				card([text("**Invalid Action**\n${target_mention} is not banned.")], 0xed4245)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"unban.reason_required": {
		label: "Unban Reason Required",
		type: "error",
		variables: {
			...ExecutorMemberVariableDefinitions,
			...TargetUserVariableDefinitions
		},
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Missing Argument**\nYou must provide a reason for removing the ban."
						),
						...usage
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"unban.bot_permission": {
		label: "Unban Bot Permission",
		type: "error",
		variables: {
			...ExecutorMemberVariableDefinitions,
			...TargetUserVariableDefinitions,
			permission_name: {
				type: "string",
				description: "The Discord permission Repaint requires to unban the user.",
				example: "Ban Members"
			}
		},
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Invalid Permissions**\nI need the **${permission_name}** permission to unban users."
						)
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"unban.reason_too_long": {
		label: "Unban Reason Too Long",
		type: "error",
		variables: {
			...ExecutorMemberVariableDefinitions,
			...TargetUserVariableDefinitions
		},
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Invalid Argument**\nUnban reasons cannot be longer than 1,024 characters."
						)
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"unban.failed": {
		label: "Unban Failed",
		type: "error",
		variables: {
			...ExecutorMemberVariableDefinitions,
			...TargetUserVariableDefinitions
		},
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Action Failed**\nFailed to unban ${target_mention}. Ensure I have the correct permissions."
						)
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"unban.done": {
		label: "Unban Done",
		type: "normal",
		variables: {
			...ExecutorMemberVariableDefinitions,
			...TargetUserVariableDefinitions,
			...InfractionVariableDefinitions,
			...InfractionEvidenceVariableDefinitions
		},
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						heading(
							"### Unbanned @${target_username}\n-# ${target_mention} (`${target_id}`) • Infraction `#${infraction_id}`",
							"target_global_avatar_url"
						),
						divider,
						text(
							"**Reason:** {{#if infraction_reason}}${infraction_reason}{{else}}No reason provided.{{/if}}{{#if infraction_evidence_count}}\n**Evidence:** ${infraction_evidence_count} {{#if infraction_evidence_count == 1}}piece{{else}}pieces{{/if}}{{/if}}"
						)
					],
					0x57f287
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"logging.unban_done": {
		label: "Log Unban Done",
		type: "normal",
		variables: {
			...ExecutorMemberVariableDefinitions,
			...TargetUserVariableDefinitions,
			...InfractionVariableDefinitions,
			...InfractionEvidenceVariableDefinitions
		},
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"### Unban - ID #${infraction_id}\n-# <t:${infraction_created_timestamp}:f>\n**Executor:** ${executor_mention} (`${executor_id}`)\n**Target:** ${target_mention} (`${target_id}`){{#if infraction_reason}}\n**Reason:** ${infraction_reason}{{/if}}{{#if infraction_expires_timestamp}}\n**Expiration:** <t:${infraction_expires_timestamp}> (<t:${infraction_expires_timestamp}:R>){{/if}}"
						),
						{ $if: "infraction_evidence_count", $then: divider },
						{
							$if: "infraction_evidence_count",
							$then: text(
								"**Evidence{{#if infraction_evidence_more}} (+${infraction_evidence_more} more){{/if}}**"
							)
						},
						{
							$if: "infraction_evidence_count",
							$then: {
								type: ComponentType.TextDisplay,
								content: {
									$each: "infraction_evidence",
									$as: "evidence",
									$template:
										"${evidence.position}. ${evidence.content|truncate:95}",
									$separator: "\n"
								}
							}
						}
					],
					0x57f287
				)
			],
			allowed_mentions: { parse: [] }
		}
	}
});
