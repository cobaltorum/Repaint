import { defineResponses } from "../responses/Define.js";
import { CARD_FLAGS, card, text } from "./Cards.js";
import { TargetMemberVariableDefinitions } from "../responses/Variables.js";

/**
 * The variable describing what happened to a screened member.
 */
const JoinActionVariableDefinitions = {
	join_action: {
		type: "string",
		description: "What happened to the member: None, Add Roles, Kick, or Ban.",
		example: "Kick"
	}
} as const;

/**
 * Configurable logs sent by join screening.
 */
export const JoinProtectionResponseDefinitions = defineResponses({
	"logging.join_screened": {
		label: "Join Screened Log",
		type: "normal",
		variables: {
			...TargetMemberVariableDefinitions,
			...JoinActionVariableDefinitions,
			screening_reason: {
				type: "string",
				description: "Why the member failed screening.",
				example: "The account is younger than the minimum age."
			}
		},
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"### Member Screened\n**Member:** ${target_mention} (`${target_id}`)\n**Reason:** ${screening_reason}\n**Action:** ${join_action}"
						)
					],
					0xe67e22
				)
			],
			allowed_mentions: { parse: [] }
		}
	}
});
