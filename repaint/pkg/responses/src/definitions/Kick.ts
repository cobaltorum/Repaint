import { ComponentType } from "@discordjs/core";
import { defineResponses } from "../responses/Define.js";
import { card, CARD_FLAGS, divider, heading, serverHeading, text, usage } from "./Cards.js";
import { InfractionEvidenceVariableDefinitions } from "../responses/variables/Evidence.js";

import {
	ExecutorMemberVariableDefinitions,
	TargetMemberVariableDefinitions
} from "../responses/variables/Members.js";

import { InfractionVariableDefinitions } from "../responses/variables/Infractions.js";

/** Configurable responses used by the kick command. */
export const KickResponseDefinitions = defineResponses({
	"kick.target_required": {
		label: "Kick Target Required",
		type: "error",
		variables: {
			...ExecutorMemberVariableDefinitions
		},
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text("**Missing Argument**\nYou must provide a member to kick."),
						...usage
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"kick.target_not_found": {
		label: "Kick Target Not Found",
		type: "error",
		variables: {
			...ExecutorMemberVariableDefinitions
		},
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[text("**Invalid Argument**\nThe member to kick could not be found.")],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"kick.self": {
		label: "Kick Self",
		type: "error",
		variables: {
			...ExecutorMemberVariableDefinitions,
			...TargetMemberVariableDefinitions
		},
		default: {
			flags: CARD_FLAGS,
			components: [
				card([text("**Invalid Argument**\nYou cannot kick yourself.")], 0xed4245)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"kick.bot": {
		label: "Kick Bot",
		type: "error",
		variables: {
			...ExecutorMemberVariableDefinitions,
			...TargetMemberVariableDefinitions
		},
		default: {
			flags: CARD_FLAGS,
			components: [card([text("**Invalid Argument**\nYou cannot kick me.")], 0xed4245)],
			allowed_mentions: { parse: [] }
		}
	},

	"kick.immune": {
		label: "Kick Immune",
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
							"**Invalid Permissions**\nYou cannot kick ${target_mention} because they have a role that is immune to kicks."
						)
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"kick.hierarchy": {
		label: "Kick Hierarchy",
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
							"**Invalid Permissions**\nYou cannot kick ${target_mention} because their highest role is equal to or above yours."
						)
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"kick.bot_hierarchy": {
		label: "Kick Bot Hierarchy",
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
							"**Invalid Permissions**\nI cannot kick ${target_mention} because their highest role is equal to or above mine."
						)
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"kick.reason_required": {
		label: "Kick Reason Required",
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
						text("**Missing Argument**\nYou must provide a reason for the kick."),
						...usage
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"kick.bot_permission": {
		label: "Kick Bot Permission",
		type: "error",
		variables: {
			...ExecutorMemberVariableDefinitions,
			...TargetMemberVariableDefinitions,
			permission_name: {
				type: "string",
				description: "The Discord permission Repaint requires to kick the member.",
				example: "Kick Members"
			}
		},
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Invalid Permissions**\nI need the **${permission_name}** permission to kick members."
						)
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"kick.reason_too_long": {
		label: "Kick Reason Too Long",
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
							"**Invalid Argument**\nKick reasons cannot be longer than 1,024 characters."
						)
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"kick.failed": {
		label: "Kick Failed",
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
							"**Action Failed**\nFailed to kick ${target_mention}. Ensure I have the correct permissions."
						)
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"kick.done": {
		label: "Kick Done",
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
							"### Kicked @${target_username}\n-# ${target_mention} (`${target_id}`) • Infraction `#${infraction_id}`",
							"target_avatar_url"
						),
						divider,
						text(
							"**Reason:** {{#if infraction_reason}}${infraction_reason}{{else}}No reason provided.{{/if}}{{#if infraction_evidence_count}}\n**Evidence:** ${infraction_evidence_count} {{#if infraction_evidence_count == 1}}piece{{else}}pieces{{/if}}{{/if}}"
						)
					],
					0xe67e22
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"kick.user_notify": {
		label: "Kick User Notify",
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
						serverHeading("You've been kicked"),
						divider,
						text(
							"{{#if infraction_reason}}**Reason:** ${infraction_reason}\n{{/if}}{{#if infraction_expires_timestamp}}**Expiration:** <t:${infraction_expires_timestamp}> (<t:${infraction_expires_timestamp}:R>)\n{{/if}}-# Infraction ID: ${infraction_id} • <t:${infraction_created_timestamp}:f>"
						)
					],
					0xe67e22
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"logging.kick_done": {
		label: "Log Kick Done",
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
							"### Kick - ID #${infraction_id}\n-# <t:${infraction_created_timestamp}:f>\n**Executor:** ${executor_mention} (`${executor_id}`)\n**Target:** ${target_mention} (`${target_id}`){{#if infraction_reason}}\n**Reason:** ${infraction_reason}{{/if}}{{#if infraction_expires_timestamp}}\n**Expiration:** <t:${infraction_expires_timestamp}> (<t:${infraction_expires_timestamp}:R>){{/if}}"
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
					0xe67e22
				)
			],
			allowed_mentions: { parse: [] }
		}
	}
});
