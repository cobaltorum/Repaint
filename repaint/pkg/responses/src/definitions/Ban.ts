import { ComponentType } from "@discordjs/core";
import { defineResponses } from "../responses/Define.js";
import { card, CARD_FLAGS, divider, heading, serverHeading, text, usage } from "./Cards.js";
import { InfractionEvidenceVariableDefinitions } from "../responses/variables/Evidence.js";

import {
	ExecutorMemberVariableDefinitions,
	TargetMemberVariableDefinitions
} from "../responses/variables/Members.js";

import { InfractionVariableDefinitions } from "../responses/variables/Infractions.js";

/** Configurable responses used by the ban command. */
export const BanResponseDefinitions = defineResponses({
	"ban.target_required": {
		label: "Ban Target Required",
		type: "error",
		variables: {
			...ExecutorMemberVariableDefinitions
		},
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[text("**Missing Argument**\nYou must provide a user to ban."), ...usage],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"ban.target_not_found": {
		label: "Ban Target Not Found",
		type: "error",
		variables: {
			...ExecutorMemberVariableDefinitions
		},
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[text("**Invalid Argument**\nThe user to ban could not be found.")],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"ban.self": {
		label: "Ban Self",
		type: "error",
		variables: {
			...ExecutorMemberVariableDefinitions,
			...TargetMemberVariableDefinitions
		},
		default: {
			flags: CARD_FLAGS,
			components: [
				card([text("**Invalid Argument**\nYou cannot ban yourself.")], 0xed4245)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"ban.bot": {
		label: "Ban Bot",
		type: "error",
		variables: {
			...ExecutorMemberVariableDefinitions,
			...TargetMemberVariableDefinitions
		},
		default: {
			flags: CARD_FLAGS,
			components: [card([text("**Invalid Argument**\nYou cannot ban me.")], 0xed4245)],
			allowed_mentions: { parse: [] }
		}
	},

	"ban.immune": {
		label: "Ban Immune",
		type: "error",
		variables: {
			...ExecutorMemberVariableDefinitions,
			...TargetMemberVariableDefinitions
		},
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Invalid Permissions**\nYou cannot ban ${target_mention} because they have a role that is immune to bans."
						)
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"ban.hierarchy": {
		label: "Ban Hierarchy",
		type: "error",
		variables: {
			...ExecutorMemberVariableDefinitions,
			...TargetMemberVariableDefinitions
		},
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Invalid Permissions**\nYou cannot ban ${target_mention} because their highest role is equal to or above yours."
						)
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"ban.bot_hierarchy": {
		label: "Ban Bot Hierarchy",
		type: "error",
		variables: {
			...ExecutorMemberVariableDefinitions,
			...TargetMemberVariableDefinitions
		},
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Invalid Permissions**\nI cannot ban ${target_mention} because their highest role is equal to or above mine."
						)
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"ban.already_banned": {
		label: "Ban Already Banned",
		type: "error",
		variables: {
			...ExecutorMemberVariableDefinitions,
			...TargetMemberVariableDefinitions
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

	"ban.reason_required": {
		label: "Ban Reason Required",
		type: "error",
		variables: {
			...ExecutorMemberVariableDefinitions,
			...TargetMemberVariableDefinitions
		},
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text("**Missing Argument**\nYou must provide a reason for the ban."),
						...usage
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"ban.invalid_expiration": {
		label: "Ban Invalid Expiration",
		type: "error",
		variables: {
			...ExecutorMemberVariableDefinitions,
			...TargetMemberVariableDefinitions
		},
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Invalid Argument**\nThe expiration is invalid. Provide a positive duration or use a permanent expiration."
						),
						...usage
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"ban.bot_permission": {
		label: "Ban Bot Permission",
		type: "error",
		variables: {
			...ExecutorMemberVariableDefinitions,
			...TargetMemberVariableDefinitions,
			permission_name: {
				type: "string",
				description: "The Discord permission Repaint requires to ban the user.",
				example: "Ban Members"
			}
		},
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Invalid Permissions**\nI need the **${permission_name}** permission to ban users."
						)
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"ban.reason_too_long": {
		label: "Ban Reason Too Long",
		type: "error",
		variables: {
			...ExecutorMemberVariableDefinitions,
			...TargetMemberVariableDefinitions
		},
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Invalid Argument**\nBan reasons cannot be longer than 1,024 characters."
						)
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"ban.failed": {
		label: "Ban Failed",
		type: "error",
		variables: {
			...ExecutorMemberVariableDefinitions,
			...TargetMemberVariableDefinitions
		},
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Action Failed**\nFailed to ban ${target_mention}. Ensure I have the correct permissions."
						)
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"ban.done": {
		label: "Ban Done",
		type: "normal",
		variables: {
			...ExecutorMemberVariableDefinitions,
			...TargetMemberVariableDefinitions,
			...InfractionVariableDefinitions,
			...InfractionEvidenceVariableDefinitions
		},
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						heading(
							"### Banned @${target_username}\n-# ${target_mention} (`${target_id}`) • Infraction `#${infraction_id}`",
							"target_avatar_url"
						),
						divider,
						text(
							"**Reason:** {{#if infraction_reason}}${infraction_reason}{{else}}No reason provided.{{/if}}\n**Expires:** {{#if infraction_expires_timestamp}}<t:${infraction_expires_timestamp}> (<t:${infraction_expires_timestamp}:R>){{else}}Never{{/if}}{{#if infraction_evidence_count}}\n**Evidence:** ${infraction_evidence_count} {{#if infraction_evidence_count == 1}}piece{{else}}pieces{{/if}}{{/if}}"
						)
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"ban.user_notify": {
		label: "Ban User Notify",
		type: "normal",
		variables: {
			...ExecutorMemberVariableDefinitions,
			...TargetMemberVariableDefinitions,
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
							"{{#if infraction_reason}}**Reason:** ${infraction_reason}\n{{/if}}{{#if infraction_expires_timestamp}}**Expiration:** <t:${infraction_expires_timestamp}> (<t:${infraction_expires_timestamp}:R>)\n{{/if}}-# Infraction ID: ${infraction_id} • <t:${infraction_created_timestamp}:f>"
						)
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"logging.ban_done": {
		label: "Log Ban Done",
		type: "normal",
		variables: {
			...ExecutorMemberVariableDefinitions,
			...TargetMemberVariableDefinitions,
			...InfractionVariableDefinitions,
			...InfractionEvidenceVariableDefinitions
		},
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"### Ban - ID #${infraction_id}\n-# <t:${infraction_created_timestamp}:f>\n**Executor:** ${executor_mention} (`${executor_id}`)\n**Target:** ${target_mention} (`${target_id}`){{#if infraction_reason}}\n**Reason:** ${infraction_reason}{{/if}}{{#if infraction_expires_timestamp}}\n**Expiration:** <t:${infraction_expires_timestamp}> (<t:${infraction_expires_timestamp}:R>){{/if}}"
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
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	}
});
