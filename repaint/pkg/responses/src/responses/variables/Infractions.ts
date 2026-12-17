import { InfractionFlag, type Infraction } from "@repaint/database";

import type { ResponseVariableDefinitions, ResponseVariableValues } from "../Types.js";

import { ExecutorMemberVariableDefinitions } from "./Members.js";
import { createResponseVariableExample } from "./Utils.js";

export const InfractionVariableDefinitions = {
	infraction_id: {
		type: "number",
		description: "The database ID of the recorded infraction.",
		example: 42
	},
	infraction_audit_log_id: {
		type: "string",
		description: "The Discord audit-log entry associated with the infraction.",
		example: "123456789012345678",
		nullable: true
	},
	infraction_action: {
		type: "string",
		description: "The action recorded by the infraction.",
		example: "Mute"
	},
	infraction_flag: {
		type: "string",
		description: "The source flag stored on the infraction.",
		example: "Quick",
		nullable: true
	},
	infraction_is_quick: {
		type: "boolean",
		description: "Whether the infraction was issued by a quick action.",
		example: true
	},
	infraction_is_native: {
		type: "boolean",
		description: "Whether a person issued the infraction through Discord itself.",
		example: false
	},
	infraction_is_automatic: {
		type: "boolean",
		description: "Whether another automated system issued the infraction.",
		example: false
	},
	infraction_reason: {
		type: "string",
		description: "The persisted reason for the infraction.",
		example: "Repeated rule violations.",
		nullable: true
	},
	infraction_created_at: {
		type: "string",
		description: "The ISO timestamp at which the infraction was recorded.",
		example: "2026-10-10T20:00:00.000Z"
	},
	infraction_created_timestamp: {
		type: "number",
		description: "The Unix timestamp in seconds at which the infraction was recorded.",
		example: 1_791_662_400
	},
	infraction_expires_at: {
		type: "string",
		description: "The ISO timestamp at which the infraction expires.",
		example: "2026-10-15T12:00:00.000Z",
		nullable: true
	},
	infraction_expires_timestamp: {
		type: "number",
		description: "The Unix timestamp in seconds at which the infraction expires.",
		example: 1_792_065_600,
		nullable: true
	},
	infraction_expires_in: {
		type: "string",
		description: "A Discord relative timestamp for the infraction expiration.",
		example: "<t:1792065600:R>",
		nullable: true
	},
	infraction_duration_ms: {
		type: "number",
		description: "The infraction duration in milliseconds.",
		example: 604_800_000,
		nullable: true
	},
	infraction_is_permanent: {
		type: "boolean",
		description: "Whether the infraction has no expiration.",
		example: false
	}
} as const satisfies ResponseVariableDefinitions;

/**
 * Variables describing one infraction in a compact list slot.
 */
export const InfractionListEntryVariableDefinitions = {
	...ExecutorMemberVariableDefinitions,
	title: {
		type: "string",
		description: "A preformatted field title for the infraction.",
		example: "Warn #123456789012345678, by @example (123456789012345678)"
	},
	value: {
		type: "string",
		description: "Preformatted compact details for the infraction.",
		example: "Repeated rule violations. - <t:1791662400>"
	},
	id: {
		type: "number",
		description: "The database ID of the infraction in this slot.",
		example: 42
	},
	audit_log_id: {
		type: "string",
		description: "The Discord audit-log entry associated with the infraction.",
		example: "123456789012345678",
		nullable: true
	},
	log_url: {
		type: "string",
		description: "A link to the infraction's log message, if it was logged.",
		example: "https://discord.com/channels/100000000000000000/100000000000000001/100000000000000002",
		nullable: true
	},
	log_urls: {
		type: "collection",
		description:
			"The infraction's log message in each channel it was sent to, the first one first. Loop over them with `$each`.",
		items: {
			url: {
				type: "string",
				description: "A link to the log message.",
				example: "https://discord.com/channels/100000000000000000/100000000000000001/100000000000000002"
			},
			channel_id: {
				type: "string",
				description: "The ID of the channel it's in.",
				example: "100000000000000001"
			}
		},
		example: [
			{
				url: "https://discord.com/channels/100000000000000000/100000000000000001/100000000000000002",
				channel_id: "100000000000000001"
			}
		]
	},
	action: {
		type: "string",
		description: "The action recorded by the infraction in this slot.",
		example: "Warn"
	},
	flag: {
		type: "string",
		description: "The source flag stored on the infraction.",
		example: "Quick",
		nullable: true
	},
	source: {
		type: "string",
		description: "The normalized source of the infraction in this slot.",
		example: "Manual"
	},
	reason: {
		type: "string",
		description: "The complete reason stored on the infraction.",
		example: "Repeated rule violations.",
		nullable: true
	},
	reason_truncated: {
		type: "string",
		description: "The infraction reason trimmed to 256 characters for list display.",
		example: "Repeated rule violations.",
		nullable: true
	},
	created_at: {
		type: "string",
		description: "The ISO timestamp at which the infraction was recorded.",
		example: "2026-10-10T20:00:00.000Z"
	},
	created_timestamp: {
		type: "number",
		description: "The infraction creation time as a Unix timestamp in seconds.",
		example: 1_791_662_400
	},
	expires_at: {
		type: "string",
		description: "The ISO timestamp at which the infraction expires.",
		example: "2026-10-15T12:00:00.000Z",
		nullable: true
	},
	expires_timestamp: {
		type: "number",
		description: "The infraction expiration as a Unix timestamp in seconds.",
		example: 1_792_065_600,
		nullable: true
	},
	expires_in: {
		type: "string",
		description: "A Discord relative timestamp for the infraction expiration.",
		example: "<t:1792065600:R>",
		nullable: true
	},
	is_permanent: {
		type: "boolean",
		description: "Whether the infraction in this slot has no expiration.",
		example: false
	},
	duration_ms: {
		type: "number",
		description: "The infraction duration in milliseconds.",
		example: 604_800_000,
		nullable: true
	},
	is_quick: {
		type: "boolean",
		description: "Whether the infraction was issued by a quick action.",
		example: false
	},
	is_native: {
		type: "boolean",
		description: "Whether the infraction was issued through Discord itself.",
		example: false
	},
	is_automatic: {
		type: "boolean",
		description: "Whether the infraction was issued by an automated system.",
		example: false
	}
} as const satisfies ResponseVariableDefinitions;

/**
 * Variables describing one page of an infraction list.
 */
export const InfractionListVariableDefinitions = {
	/**
	 * Uses the enabled inspect-infraction command's permission check for the list viewer.
	 */
	executor_is_moderator: {
		type: "boolean",
		description:
			"Whether the member viewing this list can execute the enabled inspect-infraction command.",
		example: true
	},

	infraction_list_page: {
		type: "number",
		description: "The current infraction result page.",
		example: 1
	},
	infraction_list_total_pages: {
		type: "number",
		description: "The total number of infraction result pages.",
		example: 4
	},
	infraction_list_total_results: {
		type: "number",
		description: "The total number of infractions matching the search.",
		example: 4
	},
	infraction_list_is_first_page: {
		type: "boolean",
		description: "Whether the current result is the first page.",
		example: true
	},
	infraction_list_is_last_page: {
		type: "boolean",
		description: "Whether the current result is the last page.",
		example: false
	},
	infraction_list_action_filter: {
		type: "string",
		description: "The infraction action selected by the search, if any.",
		example: "Warn",
		nullable: true
	},
	infraction_list_source_filter: {
		type: "string",
		description: "The infraction source selected by the search, if any.",
		example: "Manual",
		nullable: true
	},
	infraction_list_moderator_filter: {
		type: "string",
		description: "The Discord ID of the moderator selected by the search, if any.",
		example: "100000000000000003",
		nullable: true
	},
	infraction_list_entries: {
		type: "collection",
		description: "The infractions displayed on the current page.",
		items: InfractionListEntryVariableDefinitions,
		example: [createResponseVariableExample(InfractionListEntryVariableDefinitions)]
	}
} as const satisfies ResponseVariableDefinitions;

/** Runtime variables describing a stored infraction. */
export type InfractionVariables = ResponseVariableValues<typeof InfractionVariableDefinitions>;

/** Runtime variables describing one infraction list entry. */
export type InfractionListEntryVariables = ResponseVariableValues<
	typeof InfractionListEntryVariableDefinitions
>;

/**
 * Runtime variables describing an infraction list page.
 */
export type InfractionListVariables = ResponseVariableValues<
	typeof InfractionListVariableDefinitions
>;

/**
 * Creates variables describing a stored infraction.
 *
 * @param infraction The persisted infraction.
 * @returns The complete infraction response-variable set.
 */
export function createInfractionVariables(infraction: Infraction): InfractionVariables {
	const createdAt = new Date(infraction.created_at);
	const expiresAt = infraction.expires_at ? new Date(infraction.expires_at) : null;
	const expiresTimestamp = expiresAt ? Math.floor(expiresAt.getTime() / 1_000) : null;

	return {
		infraction_id: infraction.id,
		infraction_audit_log_id: infraction.audit_log_id,
		infraction_action: infraction.action,
		infraction_flag: infraction.flag,
		infraction_is_quick: infraction.flag === InfractionFlag.Quick,
		infraction_is_native: infraction.flag === InfractionFlag.Native,
		infraction_is_automatic: infraction.flag === InfractionFlag.Automatic,
		infraction_reason: infraction.reason,
		infraction_created_at: createdAt.toISOString(),
		infraction_created_timestamp: Math.floor(createdAt.getTime() / 1_000),
		infraction_expires_at: expiresAt?.toISOString() ?? null,
		infraction_expires_timestamp: expiresTimestamp,
		infraction_expires_in: expiresTimestamp ? `<t:${expiresTimestamp}:R>` : null,
		infraction_duration_ms: expiresAt ? expiresAt.getTime() - createdAt.getTime() : null,
		infraction_is_permanent: expiresAt === null
	};
}
