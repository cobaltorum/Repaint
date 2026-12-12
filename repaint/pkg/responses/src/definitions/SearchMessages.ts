import { defineResponses } from "../responses/Define.js";
import { card, CARD_FLAGS, text, usage } from "./Cards.js";
import { ExecutorMemberVariableDefinitions } from "../responses/variables/Members.js";

/**
 * The usage shown when a search's arguments are wrong.
 */
const SEARCH_MESSAGES_USAGE =
	"`search-messages <count> <user> [-u <users...>] [-c <channels...>] [--before <id>] [--after <id>]`";

const SearchMessagesVariableDefinitions = {
	...ExecutorMemberVariableDefinitions,
	user_id: {
		type: "string",
		description:
			"The IDs of the authors whose messages were searched, separated by commas, the base user first.",
		example: "123456789012345679, 123456789012345680"
	},
	user_mention: {
		type: "string",
		description: "Mentions of the searched authors, listed like a sentence.",
		example: "<@123456789012345679> and <@123456789012345680>"
	},
	user_count: {
		type: "number",
		description: "How many authors were searched, from 1 to 5.",
		example: 2
	},
	channel_id: {
		type: "string",
		description:
			"The IDs of the channels searched, separated by commas, or null when every channel was searched.",
		example: "123456789012345678",
		nullable: true
	},
	channel_mention: {
		type: "string",
		description:
			"Mentions of the searched channels, listed like a sentence, or null when every channel was searched.",
		example: "<#123456789012345678>",
		nullable: true
	},
	channel_count: {
		type: "number",
		description:
			"How many channels the search was limited to, from 0 to 5; 0 means every channel.",
		example: 1
	},
	search_requested: {
		type: "number",
		description: "The number of messages requested, from 1 to 500.",
		example: 50
	}
} as const;

export const SearchMessagesResponseDefinitions = defineResponses({
	"search_messages.invalid_user": {
		label: "Search Messages Invalid User",
		type: "error",
		variables: {},
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Invalid Argument**\n" +
								`Provide a user mention or ID, and at most 5 users in total with \`-u\`: ${SEARCH_MESSAGES_USAGE}.`
						),
						...usage
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"search_messages.invalid_count": {
		label: "Search Messages Invalid Count",
		type: "error",
		variables: {},
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Invalid Argument**\n" +
								`Provide a whole number from 1 to 500: ${SEARCH_MESSAGES_USAGE}.`
						),
						...usage
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"search_messages.invalid_channel": {
		label: "Search Messages Invalid Channel",
		type: "error",
		variables: {},
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Invalid Argument**\nChoose at most 5 message channels or threads in this server with `-c`."
						),
						...usage
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"search_messages.invalid_message": {
		label: "Search Messages Invalid Message",
		type: "error",
		variables: {},
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Invalid Argument**\nProvide a message ID or link for `--before` and `--after`."
						),
						...usage
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"search_messages.invalid_range": {
		label: "Search Messages Invalid Range",
		type: "error",
		variables: {},
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Invalid Argument**\nThe `--after` message must be older than the `--before` message."
						),
						...usage
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"search_messages.invalid_arguments": {
		label: "Search Messages Invalid Arguments",
		type: "error",
		variables: {},
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text("**Invalid Argument**\n" + `Use ${SEARCH_MESSAGES_USAGE}.`),
						...usage
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"search_messages.permission_denied": {
		label: "Search Messages Permission Denied",
		type: "error",
		variables: {
			...SearchMessagesVariableDefinitions,
			denied_channel_mention: {
				type: "string",
				description:
					"Mentions of the searched channels whose message history the executor can't read.",
				example: "<#123456789012345678>"
			}
		},
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Invalid Permissions**\nYou do not have permission to read the message history in ${denied_channel_mention}."
						)
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"search_messages.failed": {
		label: "Search Messages Failed",
		type: "error",
		variables: SearchMessagesVariableDefinitions,
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Action Failed**\nThe stored messages could not be searched. Please try again."
						)
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"search_messages.no_matches": {
		label: "Search Messages No Matches",
		type: "normal",
		variables: SearchMessagesVariableDefinitions,
		default: {
			content: "No stored messages from ${user_mention} were found{{#if channel_mention}} in ${channel_mention}{{/if}}. Only messages Repaint saw within its retention period are kept.",
			allowed_mentions: { parse: [] }
		}
	},

	"search_messages.done": {
		label: "Search Messages Done",
		type: "normal",
		variables: {
			...SearchMessagesVariableDefinitions,
			search_found: {
				type: "number",
				description: "The number of messages found and included in the file.",
				example: 50
			},
			search_deleted: {
				type: "number",
				description: "How many of the found messages were deleted on Discord.",
				example: 3
			},
			transcript_url: {
				type: "string",
				description:
					"The encrypted transcript URL, or null when unavailable or disabled.",
				example: "https://transcripts.example/t/example#key",
				nullable: true
			},
			transcript_failed: {
				type: "boolean",
				description: "Whether the search finished but transcript generation failed.",
				example: false
			}
		},
		attachments: {
			messages_file: {
				label: "Messages text file",
				description:
					"A plain text list of every message found, for reading without opening the transcript.",
				filename: "messages-123456789012345679-123456789012345680.txt"
			}
		},
		default: {
			content: "Found **${search_found}** {{#if search_found == 1}}message{{else}}messages{{/if}} from ${user_mention}{{#if channel_mention}} in ${channel_mention}{{/if}}{{#if search_deleted > 0}}, including **${search_deleted}** deleted{{/if}}.{{#if transcript_url}} [View transcript](${transcript_url}){{/if}}{{#if transcript_failed}}\nThe transcript could not be created.{{/if}}",
			allowed_mentions: { parse: [] }
		}
	}
});
