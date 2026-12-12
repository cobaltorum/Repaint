import { ComponentType } from "@discordjs/core";
import { defineResponses } from "../responses/Define.js";
import { card, CARD_FLAGS, divider, heading, serverHeading, text, usage } from "./Cards.js";
import { InfractionEvidenceVariableDefinitions } from "../responses/variables/Evidence.js";

import {
	ExecutorMemberVariableDefinitions,
	TargetMemberVariableDefinitions
} from "../responses/variables/Members.js";

import { InfractionVariableDefinitions } from "../responses/variables/Infractions.js";

/** Configurable responses used by the warn command. */
export const WarnResponseDefinitions = defineResponses({
	"warn.immune": {
		label: "Warn Immune",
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
							"**Invalid Permissions**\nYou cannot warn ${target_mention} because they have a role that is immune to warnings."
						)
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"warn.hierarchy": {
		label: "Warn Hierarchy",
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
							"**Invalid Permissions**\nYou cannot warn ${target_mention} because their highest role is equal to or above yours."
						)
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"warn.self": {
		label: "Warn Self",
		type: "error",
		variables: {
			...ExecutorMemberVariableDefinitions,
			...TargetMemberVariableDefinitions
		},
		default: {
			flags: CARD_FLAGS,
			components: [
				card([text("**Invalid Argument**\nYou cannot warn yourself.")], 0xed4245)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"warn.bot": {
		label: "Warn Bot",
		type: "error",
		variables: {
			...ExecutorMemberVariableDefinitions,
			...TargetMemberVariableDefinitions
		},
		default: {
			flags: CARD_FLAGS,
			components: [card([text("**Invalid Argument**\nYou cannot warn me.")], 0xed4245)],
			allowed_mentions: { parse: [] }
		}
	},

	"warn.reason_required": {
		label: "Warn Reason Required",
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
							"**Missing Argument**\nYou must provide a reason for the warning."
						),
						...usage
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"warn.invalid_expiration": {
		label: "Warn Invalid Expiration",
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
							"**Invalid Argument**\nThe expiration is invalid. Provide a duration such as `7d`, or use a permanent expiration."
						),
						...usage
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"warn.reason_too_long": {
		label: "Warn Reason Too Long",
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
							"**Invalid Argument**\nWarning reasons cannot be longer than 1,024 characters."
						)
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"warn.target_required": {
		label: "Warn Target Required",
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
							"**Missing Argument**\nYou must provide a target member to warn."
						),
						...usage
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"warn.target_not_found": {
		label: "Warn Target Not Found",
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

	"warn.done": {
		label: "Warn Done",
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
							"### Warned @${target_username}\n-# ${target_mention} (`${target_id}`) • Infraction `#${infraction_id}`",
							"target_avatar_url"
						),
						divider,
						text(
							"**Reason:** {{#if infraction_reason}}${infraction_reason}{{else}}No reason provided.{{/if}}{{#if infraction_expires_timestamp}}\n**Expires:** <t:${infraction_expires_timestamp}> (<t:${infraction_expires_timestamp}:R>){{/if}}{{#if infraction_evidence_count}}\n**Evidence:** ${infraction_evidence_count} {{#if infraction_evidence_count == 1}}piece{{else}}pieces{{/if}}{{/if}}"
						)
					],
					0xfee75c
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"warn.user_notify": {
		label: "Warn User Notify",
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
						serverHeading("You've been warned"),
						divider,
						text(
							"{{#if infraction_reason}}**Reason:** ${infraction_reason}\n{{/if}}{{#if infraction_expires_timestamp}}**Expiration:** <t:${infraction_expires_timestamp}> (<t:${infraction_expires_timestamp}:R>)\n{{/if}}-# Infraction ID: ${infraction_id} • <t:${infraction_created_timestamp}:f>"
						)
					],
					0xfee75c
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"logging.warn_done": {
		label: "Log Warn Done",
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
							"### Warn - ID #${infraction_id}\n-# <t:${infraction_created_timestamp}:f>\n**Executor:** ${executor_mention} (`${executor_id}`)\n**Target:** ${target_mention} (`${target_id}`){{#if infraction_reason}}\n**Reason:** ${infraction_reason}{{/if}}{{#if infraction_expires_timestamp}}\n**Expiration:** <t:${infraction_expires_timestamp}> (<t:${infraction_expires_timestamp}:R>){{/if}}"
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
					0xfee75c
				)
			],
			allowed_mentions: { parse: [] }
		}
	}
});
