import { defineResponses } from "../responses/Define.js";
import { card, CARD_FLAGS, divider, serverHeading, text, usage } from "./Cards.js";
import {
	ExecutorMemberVariableDefinitions,
	InfractionVariableDefinitions,
	TargetMemberVariableDefinitions
} from "../responses/Variables.js";

/**
 * Variables available before an infraction record has been resolved. The ID is null when none
 * was given and the executor's last infraction will be used.
 */
const InfractionIDVariableDefinitions = {
	infraction_id: { ...InfractionVariableDefinitions.infraction_id, nullable: true }
} as const;

/**
 * Variables describing a completed infraction-reason update.
 */
const CompleteReasonUpdateVariables = {
	...ExecutorMemberVariableDefinitions,
	...TargetMemberVariableDefinitions,
	...InfractionVariableDefinitions,
	infraction_previous_reason: {
		type: "string",
		description: "The reason stored before the update.",
		example: "Previous reason.",
		nullable: true
	}
} as const;

/**
 * Configurable responses used by the update-infraction-reason command.
 */
export const UpdateInfractionReasonResponseDefinitions = defineResponses({
	"update_infraction_reason.id_required": {
		label: "Update Infraction Reason ID Required",
		type: "error",
		variables: ExecutorMemberVariableDefinitions,
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Missing Argument**\nYou haven't issued any infractions here yet. Provide an infraction ID."
						),
						...usage
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"update_infraction_reason.reason_required": {
		label: "Update Infraction Reason Reason Required",
		type: "error",
		variables: {
			...ExecutorMemberVariableDefinitions,
			...InfractionIDVariableDefinitions
		},
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Missing Argument**\nYou must provide a new reason{{#if infraction_id}} for infraction #${infraction_id}{{/if}}."
						),
						...usage
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"update_infraction_reason.reason_too_long": {
		label: "Update Infraction Reason Reason Too Long",
		type: "error",
		variables: {
			...ExecutorMemberVariableDefinitions,
			...InfractionIDVariableDefinitions
		},
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Invalid Argument**\nInfraction reasons cannot exceed 1,024 characters."
						)
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"update_infraction_reason.not_found": {
		label: "Update Infraction Reason Not Found",
		type: "error",
		variables: {
			...ExecutorMemberVariableDefinitions,
			...InfractionIDVariableDefinitions
		},
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Invalid Argument**\nInfraction `${infraction_id}` could not be found."
						)
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"update_infraction_reason.done": {
		label: "Update Infraction Reason Done",
		type: "normal",
		variables: CompleteReasonUpdateVariables,
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"Successfully updated the reason of ${infraction_action|lower} infraction with ID `#${infraction_id}`."
						)
					],
					0x57f287
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"update_infraction_reason.user_notify": {
		label: "Update Infraction Reason User Notify",
		type: "normal",
		variables: CompleteReasonUpdateVariables,
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						serverHeading("${infraction_action} Reason Updated"),
						divider,
						text(
							"**Old Reason**\n>>> {{#if infraction_previous_reason}}${infraction_previous_reason}{{else}}No reason provided.{{/if}}"
						),
						text(
							"**New Reason**\n>>> {{#if infraction_reason}}${infraction_reason}{{else}}No reason provided.{{/if}}"
						),
						text(
							"-# Infraction ID: ${infraction_id} • <t:${current_unix_timestamp}:f>"
						)
					],
					0x5865f2
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"logging.update_infraction_reason": {
		label: "Log Update Infraction Reason",
		type: "normal",
		variables: CompleteReasonUpdateVariables,
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"### ${infraction_action} Updated - ID #${infraction_id}\n-# <t:${current_unix_timestamp}:f>\n**Executor:** ${executor_mention} (`${executor_id}`)\n**Target:** ${target_mention} (`${target_id}`)"
						),
						divider,
						text(
							"**Reason (Before)**\n>>> {{#if infraction_previous_reason}}${infraction_previous_reason}{{else}}No reason provided.{{/if}}"
						),
						text(
							"**Reason (After)**\n>>> {{#if infraction_reason}}${infraction_reason}{{else}}No reason provided.{{/if}}"
						)
					],
					0x5865f2
				)
			],
			allowed_mentions: { parse: [] }
		}
	}
});
