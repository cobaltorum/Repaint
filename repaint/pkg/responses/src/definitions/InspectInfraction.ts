import { ComponentType } from "@discordjs/core";

import { defineResponses } from "../responses/Define.js";
import { card, CARD_FLAGS, divider, text, usage } from "./Cards.js";
import { InfractionEvidenceVariableDefinitions } from "../responses/variables/Evidence.js";
import {
	ExecutorMemberVariableDefinitions,
	InfractionVariableDefinitions,
	TargetMemberVariableDefinitions
} from "../responses/Variables.js";

/**
 * Variables available before an infraction record has been resolved.
 */
const InfractionIDVariableDefinitions = {
	infraction_id: InfractionVariableDefinitions.infraction_id
};

/** The colour the logs use for each kind of infraction, so its details match. */
const InfractionAccent = {
	$if: 'infraction_action == "Ban"',
	$then: 0xed4245,
	$else: {
		$if: 'infraction_action == "Kick"',
		$then: 0xe67e22,
		$else: {
			$if: 'infraction_action == "Mute"',
			$then: 0xef975c,
			$else: { $if: 'infraction_action == "Warn"', $then: 0xfee75c }
		}
	}
} as const;

/**
 * Configurable responses used by the inspect-infraction command.
 */
export const InspectInfractionResponseDefinitions = defineResponses({
	"inspect_infraction.id_required": {
		label: "Inspect Infraction ID Required",
		type: "error",
		variables: ExecutorMemberVariableDefinitions,
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text("**Missing Argument**\nYou must provide an infraction ID."),
						...usage
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"inspect_infraction.not_found": {
		label: "Inspect Infraction Not Found",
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

	"inspect_infraction.result": {
		label: "Inspect Infraction Result",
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
							"# ${infraction_action} #${infraction_id}\n" +
								"-# <t:${infraction_created_timestamp}:F>\n" +
								"**Target:** ${target_mention} (`${target_id}`)\n" +
								"**Issued By:** ${executor_mention} (`${executor_id}`)\n" +
								"**Source:** {{#if infraction_flag}}${infraction_flag}{{else}}Manual{{/if}}" +
								"{{#if infraction_audit_log_id}}\n**Audit Log ID:** `${infraction_audit_log_id}`{{/if}}"
						),
						{ $if: "infraction_reason", $then: divider },
						{
							$if: "infraction_reason",
							$then: text("## Reason\n${infraction_reason}")
						},
						{
							$if: 'infraction_expires_timestamp != null || infraction_action == "Mute" || infraction_action == "Ban"',
							$then: divider
						},
						{
							$if: 'infraction_expires_timestamp != null || infraction_action == "Mute" || infraction_action == "Ban"',
							$then: text(
								"## {{#if infraction_expires_timestamp != null && infraction_expires_timestamp <= current_unix_timestamp}}Expired{{else}}Expires{{/if}}\n" +
									"{{#if infraction_expires_timestamp != null}}<t:${infraction_expires_timestamp}:F> (${infraction_expires_in}){{else}}Never{{/if}}"
							)
						},
						{ $if: "infraction_evidence_count", $then: divider },
						{ $if: "infraction_evidence_count", $then: text("## Evidence") },
						{
							$if: "infraction_evidence_count",
							$then: {
								type: ComponentType.TextDisplay,
								content: {
									$each: "infraction_evidence",
									$as: "evidence",
									$template:
										"${evidence.position}. ${evidence.content|truncate:300}\n-# `${evidence.id}` by ${evidence.author_mention} <t:${evidence.created_timestamp}:R>",
									$separator: "\n"
								}
							}
						},
						{
							$if: "infraction_evidence_more",
							$then: text(
								"-# And ${infraction_evidence_more} more on the moderation dashboard."
							)
						}
					],
					InfractionAccent
				)
			],
			allowed_mentions: { parse: [] }
		}
	}
});
