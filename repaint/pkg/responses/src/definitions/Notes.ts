import { defineResponses } from "../responses/Define.js";
import { card, CARD_FLAGS, divider, text, usage } from "./Cards.js";
import {
	ExecutorMemberVariableDefinitions,
	TargetMemberVariableDefinitions
} from "../responses/Variables.js";
import { createResponseVariableExample } from "../responses/variables/Utils.js";

/**
 * Variables describing one moderator note.
 */
const NoteVariableDefinitions = {
	note_id: {
		type: "string",
		description: "The ID of the note.",
		example: "123456789012345678"
	},
	note_content: {
		type: "string",
		description: "The note's text.",
		example: "Warned verbally in voice chat about spam."
	},
	note_author_id: {
		type: "string",
		description: "The Discord ID of the moderator who wrote the note.",
		example: "100000000000000003"
	}
} as const;

/**
 * Variables describing one note in a note list.
 */
const NoteListEntryVariableDefinitions = {
	id: {
		type: "string",
		description: "The ID of the note.",
		example: "123456789012345678"
	},
	content: {
		type: "string",
		description: "The note's text.",
		example: "Warned verbally in voice chat about spam."
	},
	author_id: {
		type: "string",
		description: "The Discord ID of the moderator who wrote the note.",
		example: "100000000000000003"
	},
	author_username: {
		type: "string",
		description: "The username of the moderator who wrote the note.",
		example: "moderator"
	},
	created_timestamp: {
		type: "number",
		description: "When the note was written, as a Unix timestamp in seconds.",
		example: 1_791_662_400
	},
	updated_timestamp: {
		type: "number",
		description:
			"When the note was last edited, as a Unix timestamp in seconds, or null when it never was.",
		example: 1_791_666_000,
		nullable: true
	}
} as const;

/**
 * Variables describing one page of a user's notes.
 */
const NoteListVariableDefinitions = {
	note_list_page: {
		type: "number",
		description: "The current page.",
		example: 1
	},
	note_list_total_pages: {
		type: "number",
		description: "The total number of pages.",
		example: 2
	},
	note_list_total_results: {
		type: "number",
		description: "The total number of notes on the user.",
		example: 7
	},
	note_list_entries: {
		type: "collection",
		description: "The notes shown on the current page.",
		items: NoteListEntryVariableDefinitions,
		example: [createResponseVariableExample(NoteListEntryVariableDefinitions)]
	}
} as const;

/** The red used by every error embed. */
const ERROR_COLOR = 0xed4245;

/**
 * Configurable responses used by the note command.
 */
export const NoteResponseDefinitions = defineResponses({
	"note.target_not_found": {
		label: "Note Target Not Found",
		type: "error",
		variables: ExecutorMemberVariableDefinitions,
		default: {
			flags: CARD_FLAGS,
			components: [
				card([text("**Invalid Argument**\nThat user could not be found.")], ERROR_COLOR)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"note.content_required": {
		label: "Note Content Required",
		type: "error",
		variables: ExecutorMemberVariableDefinitions,
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text("**Missing Argument**\nYou must provide the note's text."),
						...usage
					],
					ERROR_COLOR
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"note.content_too_long": {
		label: "Note Content Too Long",
		type: "error",
		variables: ExecutorMemberVariableDefinitions,
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Invalid Argument**\nNotes cannot be longer than 1,000 characters."
						)
					],
					ERROR_COLOR
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"note.id_required": {
		label: "Note ID Required",
		type: "error",
		variables: ExecutorMemberVariableDefinitions,
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[text("**Missing Argument**\nYou must provide a note ID."), ...usage],
					ERROR_COLOR
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"note.not_found": {
		label: "Note Not Found",
		type: "error",
		variables: ExecutorMemberVariableDefinitions,
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Invalid Argument**\nNo note with that ID was found in this server."
						)
					],
					ERROR_COLOR
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"note.pagination_denied": {
		label: "Note List Pagination Denied",
		type: "error",
		variables: ExecutorMemberVariableDefinitions,
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Invalid Permissions**\nOnly the member who opened this list can use its controls."
						)
					],
					ERROR_COLOR
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"note.added": {
		label: "Note Added",
		type: "normal",
		variables: {
			...ExecutorMemberVariableDefinitions,
			...TargetMemberVariableDefinitions,
			...NoteVariableDefinitions
		},
		default: {
			content: "Added note `#${note_id}` to ${target_mention}.",
			allowed_mentions: { parse: [] }
		}
	},

	"note.edited": {
		label: "Note Edited",
		type: "normal",
		variables: {
			...ExecutorMemberVariableDefinitions,
			...NoteVariableDefinitions
		},
		default: {
			content: "Edited note `#${note_id}`.",
			allowed_mentions: { parse: [] }
		}
	},

	"note.removed": {
		label: "Note Removed",
		type: "normal",
		variables: {
			...ExecutorMemberVariableDefinitions,
			...NoteVariableDefinitions
		},
		default: {
			content: "Removed note `#${note_id}`.",
			allowed_mentions: { parse: [] }
		}
	},

	"note.list_empty": {
		label: "Note List Empty",
		type: "normal",
		variables: {
			...ExecutorMemberVariableDefinitions,
			...TargetMemberVariableDefinitions,
			...NoteListVariableDefinitions
		},
		default: {
			flags: CARD_FLAGS,
			components: [card([text("No notes were found for ${target_mention}.")], 0x23272a)],
			allowed_mentions: { parse: [] }
		}
	},

	"note.list": {
		label: "Note List",
		type: "normal",
		variables: {
			...ExecutorMemberVariableDefinitions,
			...TargetMemberVariableDefinitions,
			...NoteListVariableDefinitions
		},
		default: {
			flags: CARD_FLAGS,
			components: [
				card([
					text("# Notes for @${target_username}\n-# User ID: `${target_id}`"),
					divider,
					{
						$each: "note_list_entries",
						$as: "entry",
						$template: text(
							"**#${entry.id}** by <@${entry.author_id}> <t:${entry.created_timestamp}:R>{{#if entry.updated_timestamp}} (edited <t:${entry.updated_timestamp}:R>){{/if}}\n${entry.content}"
						)
					}
				])
			],
			allowed_mentions: { parse: [] }
		}
	}
});
