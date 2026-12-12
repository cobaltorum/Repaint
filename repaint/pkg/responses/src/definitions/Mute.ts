import { ComponentType } from "@discordjs/core";
import { defineResponses } from "../responses/Define.js";
import { card, CARD_FLAGS, divider, heading, serverHeading, text, usage } from "./Cards.js";
import { InfractionEvidenceVariableDefinitions } from "../responses/variables/Evidence.js";

import {
	ExecutorMemberVariableDefinitions,
	TargetMemberVariableDefinitions
} from "../responses/variables/Members.js";

import { InfractionVariableDefinitions } from "../responses/variables/Infractions.js";

/** Configurable responses used by the mute command. */
export const MuteResponseDefinitions = defineResponses({
	"mute.target_required": {
		label: "Mute Target Required",
		type: "error",
		variables: {
			...ExecutorMemberVariableDefinitions
		},
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Missing Argument**\nYou must provide a target member to mute."
						),
						...usage
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"mute.target_not_found": {
		label: "Mute Target Not Found",
		type: "error",
		variables: {
			...ExecutorMemberVariableDefinitions
		},
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[text("**Invalid Argument**\nThe target member could not be found.")],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"mute.immune": {
		label: "Mute Immune",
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
							"**Invalid Permissions**\nYou cannot mute ${target_mention} because they have a role that is immune to mutes."
						)
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"mute.hierarchy": {
		label: "Mute Hierarchy",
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
							"**Invalid Permissions**\nYou cannot mute ${target_mention} because their highest role is equal to or above yours."
						)
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"mute.self": {
		label: "Mute Self",
		type: "error",
		variables: {
			...ExecutorMemberVariableDefinitions,
			...TargetMemberVariableDefinitions
		},
		default: {
			flags: CARD_FLAGS,
			components: [
				card([text("**Invalid Argument**\nYou cannot mute yourself.")], 0xed4245)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"mute.bot": {
		label: "Mute Bot",
		type: "error",
		variables: {
			...ExecutorMemberVariableDefinitions,
			...TargetMemberVariableDefinitions
		},
		default: {
			flags: CARD_FLAGS,
			components: [card([text("**Invalid Argument**\nYou cannot mute me.")], 0xed4245)],
			allowed_mentions: { parse: [] }
		}
	},

	"mute.admin": {
		label: "Mute Admin",
		type: "error",
		variables: {
			...ExecutorMemberVariableDefinitions,
			...TargetMemberVariableDefinitions
		},
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[text("**Invalid Argument**\nYou cannot mute an administrator.")],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"mute.reason_required": {
		label: "Mute Reason Required",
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
						text("**Missing Argument**\nYou must provide a reason for the mute."),
						...usage
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"mute.expiration_required": {
		label: "Mute Expiration Required",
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
							"**Missing Argument**\nYou must provide an expiration for the mute."
						),
						...usage
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"mute.invalid_expiration": {
		label: "Mute Invalid Expiration",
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
							"**Invalid Argument**\nThe expiration is invalid. Provide a duration between 1 minute and 28 days."
						),
						...usage
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"mute.bot_hierarchy": {
		label: "Mute Bot Hierarchy",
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
							"**Invalid Permissions**\nI cannot mute ${target_mention} because their highest role is equal to or above mine."
						)
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"mute.bot_permission": {
		label: "Mute Bot Permission",
		type: "error",
		variables: {
			...ExecutorMemberVariableDefinitions,
			...TargetMemberVariableDefinitions,
			permission_name: {
				type: "string",
				description: "The Discord permission Repaint requires to mute the member.",
				example: "Moderate Members"
			}
		},
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Invalid Permissions**\nI need the **${permission_name}** permission to mute members."
						)
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"mute.reason_too_long": {
		label: "Mute Reason Too Long",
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
							"**Invalid Argument**\nMute reasons cannot be longer than 1,024 characters."
						)
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"mute.failed": {
		label: "Mute Failed",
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
							"**Action Failed**\nFailed to mute ${target_mention}. Ensure I have the correct permissions."
						)
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"mute.done": {
		label: "Mute Done",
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
							"### Muted @${target_username}\n-# ${target_mention} (`${target_id}`) • Infraction `#${infraction_id}`",
							"target_avatar_url"
						),
						divider,
						text(
							"**Reason:** {{#if infraction_reason}}${infraction_reason}{{else}}No reason provided.{{/if}}{{#if infraction_expires_timestamp}}\n**Ends:** <t:${infraction_expires_timestamp}> (<t:${infraction_expires_timestamp}:R>){{/if}}{{#if infraction_evidence_count}}\n**Evidence:** ${infraction_evidence_count} {{#if infraction_evidence_count == 1}}piece{{else}}pieces{{/if}}{{/if}}"
						)
					],
					0xef975c
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"mute.user_notify": {
		label: "Mute User Notify",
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
						serverHeading("You've been muted"),
						divider,
						text(
							"{{#if infraction_reason}}**Reason:** ${infraction_reason}\n{{/if}}{{#if infraction_expires_timestamp}}**Expiration:** <t:${infraction_expires_timestamp}> (<t:${infraction_expires_timestamp}:R>)\n{{/if}}-# Infraction ID: ${infraction_id} • <t:${infraction_created_timestamp}:f>"
						)
					],
					0xef975c
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"logging.mute_done": {
		label: "Log Mute Done",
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
							"### Mute - ID #${infraction_id}\n-# <t:${infraction_created_timestamp}:f>\n**Executor:** ${executor_mention} (`${executor_id}`)\n**Target:** ${target_mention} (`${target_id}`){{#if infraction_reason}}\n**Reason:** ${infraction_reason}{{/if}}{{#if infraction_expires_timestamp}}\n**Expiration:** <t:${infraction_expires_timestamp}> (<t:${infraction_expires_timestamp}:R>){{/if}}"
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
					0xef975c
				)
			],
			allowed_mentions: { parse: [] }
		}
	}
});
