import type { InfractionEvidence } from "@repaint/database";

import type { ResponseVariableDefinitions, ResponseVariableValues } from "../Types.js";

import { createResponseVariableExample } from "./Utils.js";

/**
 * The most pieces of evidence one collection holds. The rest are only counted, so a default
 * template listing them fits in one embed field or message.
 */
export const LISTED_EVIDENCE_LIMIT = 10;

/**
 * Variables describing one piece of evidence in a collection.
 */
export const EvidenceItemVariableDefinitions = {
	id: {
		type: "number",
		description: "The evidence's ID, which deleting it takes.",
		example: 42
	},
	position: {
		type: "number",
		description: "The piece's number among the infraction's evidence, from 1.",
		example: 1
	},
	kind: {
		type: "string",
		description: "Link, Text, or Media for files in the evidence channel.",
		example: "Link"
	},
	is_link: {
		type: "boolean",
		description:
			"Whether it's a link, which files are too. Links are always http or https URLs.",
		example: true
	},
	content: {
		type: "string",
		description: "The link, the text, or a link to the message holding the files.",
		example: "https://discord.com/channels/1/2/3"
	},
	author_id: {
		type: "string",
		description: "The Discord ID of the moderator who added it.",
		example: "100000000000000003"
	},
	author_mention: {
		type: "string",
		description: "A mention of the moderator who added it.",
		example: "<@100000000000000003>"
	},
	created_timestamp: {
		type: "number",
		description: "When it was added, as a Unix timestamp in seconds.",
		example: 1_791_662_400
	}
} as const satisfies ResponseVariableDefinitions;

/**
 * Builds the definitions of an evidence collection and its counts.
 *
 * @param name The collection's name, which the counts are named after.
 * @param description What the collection holds.
 * @returns The definitions.
 */
function defineEvidenceList<const Name extends string>(name: Name, description: string) {
	return {
		[name]: {
			type: "collection",
			description: `${description} Holds at most ${LISTED_EVIDENCE_LIMIT}, the oldest first; loop over it with \`$each\`.`,
			items: EvidenceItemVariableDefinitions,
			example: [createResponseVariableExample(EvidenceItemVariableDefinitions)]
		},
		[`${name}_count`]: {
			type: "number",
			description: "How many pieces there are in all.",
			example: 1
		},
		[`${name}_more`]: {
			type: "number",
			description: `How many pieces the list leaves out, past the first ${LISTED_EVIDENCE_LIMIT}.`,
			example: 0
		}
	} as {
		readonly [Key in Name]: {
			readonly type: "collection";
			readonly description: string;
			readonly items: typeof EvidenceItemVariableDefinitions;
			readonly example: readonly EvidenceItemVariables[];
		};
	} & {
		readonly [Key in `${Name}_count` | `${Name}_more`]: {
			readonly type: "number";
			readonly description: string;
			readonly example: number;
		};
	};
}

/**
 * Variables listing an infraction's evidence.
 */
export const InfractionEvidenceVariableDefinitions = defineEvidenceList(
	"infraction_evidence",
	"The infraction's evidence."
);

/**
 * Variables listing evidence just added to an infraction.
 */
export const EvidenceAddedVariableDefinitions = defineEvidenceList(
	"evidence_added",
	"The evidence just added, numbered where it sits among the infraction's."
);

/**
 * Variables listing evidence just deleted from an infraction.
 */
export const EvidenceDeletedVariableDefinitions = defineEvidenceList(
	"evidence_deleted",
	"The evidence just deleted, numbered in this list."
);

/** Runtime variables describing one piece of evidence. */
export type EvidenceItemVariables = ResponseVariableValues<typeof EvidenceItemVariableDefinitions>;

/**
 * Creates an evidence collection and its counts.
 *
 * @param name The collection's name.
 * @param evidence The evidence, oldest first.
 * @param start The first piece's position.
 * @returns The collection, holding at most {@link LISTED_EVIDENCE_LIMIT} pieces, and its counts.
 */
export function createEvidenceListVariables<const Name extends string>(
	name: Name,
	evidence: readonly InfractionEvidence[],
	start = 1
): Record<Name, EvidenceItemVariables[]> & Record<`${Name}_count` | `${Name}_more`, number> {
	const listed = evidence.slice(0, LISTED_EVIDENCE_LIMIT).map((item, index) => ({
		id: item.id,
		position: start + index,
		kind: item.kind,
		is_link: item.kind !== "Text",
		content: item.content,
		author_id: item.author_id,
		author_mention: `<@${item.author_id}>`,
		created_timestamp: Math.floor(new Date(item.created_at).getTime() / 1_000)
	}));

	return {
		[name]: listed,
		[`${name}_count`]: evidence.length,
		[`${name}_more`]: evidence.length - listed.length
	} as Record<Name, EvidenceItemVariables[]> & Record<`${Name}_count` | `${Name}_more`, number>;
}
