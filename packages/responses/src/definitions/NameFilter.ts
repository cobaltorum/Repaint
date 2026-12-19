import { defineResponses } from "../responses/Define.js";
import { CARD_FLAGS, card, text } from "./Cards.js";
import { TargetMemberVariableDefinitions } from "../responses/Variables.js";

/**
 * Configurable logs sent when Repaint changes a member's name.
 */
export const NameFilterResponseDefinitions = defineResponses({
	"logging.name_filtered": {
		label: "Name Filtered Log",
		type: "normal",
		variables: {
			...TargetMemberVariableDefinitions,
			previous_name: {
				type: "string",
				description: "The name the member was shown with before it was replaced.",
				example: "!!!Hoisted"
			},
			nickname: {
				type: "string",
				description: "The nickname Repaint gave the member.",
				example: "Hoisted"
			},
			name_filter_reason: {
				type: "string",
				description: "Why the name was replaced.",
				example: "The name started with symbols."
			}
		},
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"### Name Filtered\n**Member:** ${target_mention} (`${target_id}`)\n**Previous Name:** ${previous_name}\n**New Nickname:** ${nickname}\n**Reason:** ${name_filter_reason}"
						)
					],
					0xe67e22
				)
			],
			allowed_mentions: { parse: [] }
		}
	}
});
