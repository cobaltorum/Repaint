import { BanRequestStatus, type BanRequest } from "@repaint/database";

import type { ResponseVariableDefinitions, ResponseVariableValues } from "../Types.js";
import { breakNullableMassMentions } from "./Utils.js";

/** Variables describing one persisted ban request and its review state. */
export const BanRequestVariableDefinitions = {
	ban_request_id: {
		type: "string",
		description: "The database ID of the ban request.",
		example: "123456789012345678"
	},
	ban_request_status: {
		type: "string",
		description: "The current status of the ban request.",
		example: "Pending"
	},
	ban_request_is_accepted: {
		type: "boolean",
		description: "Whether the ban request was accepted.",
		example: false
	},
	ban_request_is_denied: {
		type: "boolean",
		description: "Whether the ban request was denied.",
		example: false
	},
	ban_request_is_disregarded: {
		type: "boolean",
		description: "Whether the ban request was disregarded.",
		example: false
	},
	ban_request_reason: {
		type: "string",
		description: "The reason supplied with the ban request.",
		example: "Repeated malicious behavior.",
		nullable: true
	},
	ban_request_requested_at: {
		type: "string",
		description: "The ISO timestamp at which the request was submitted.",
		example: "2026-10-19T12:00:00.000Z"
	},
	ban_request_requested_timestamp: {
		type: "number",
		description: "The Unix timestamp at which the request was submitted.",
		example: 1_792_411_200
	},
	ban_request_expires_at: {
		type: "string",
		description: "The ISO timestamp at which an accepted temporary ban expires.",
		example: "2026-10-26T12:00:00.000Z",
		nullable: true
	},
	ban_request_expires_timestamp: {
		type: "number",
		description: "The Unix timestamp at which an accepted temporary ban expires.",
		example: 1_793_016_000,
		nullable: true
	},
	ban_request_expires_in: {
		type: "string",
		description: "A Discord relative timestamp for the requested ban expiration.",
		example: "<t:1793016000:R>",
		nullable: true
	},
	ban_request_is_permanent: {
		type: "boolean",
		description: "Whether the requested ban has no expiration.",
		example: false
	},
	ban_request_target_timed_out: {
		type: "boolean",
		description: "Whether Repaint timed out the target while the request was pending.",
		example: true
	},
	ban_request_review_message_id: {
		type: "string",
		description: "The Discord ID of the webhook review message.",
		example: "123456789012345678",
		nullable: true
	},
	ban_request_review_action: {
		type: "string",
		description: "The action taken by the reviewer.",
		example: "Accepted",
		nullable: true
	},
	ban_request_review_reason: {
		type: "string",
		description: "The reason supplied by the reviewer.",
		example: "The evidence was insufficient.",
		nullable: true
	},
	ban_request_resolved_at: {
		type: "string",
		description: "The ISO timestamp at which the request was resolved.",
		example: "2026-10-19T12:10:00.000Z",
		nullable: true
	},
	ban_request_resolved_timestamp: {
		type: "number",
		description: "The Unix timestamp at which the request was resolved.",
		example: 1_792_411_800,
		nullable: true
	},
	ban_request_infraction_id: {
		type: "string",
		description: "The infraction created by an accepted request.",
		example: "123456789012345678",
		nullable: true
	}
} as const satisfies ResponseVariableDefinitions;

/** Runtime variables describing one persisted ban request. */
export type BanRequestVariables = ResponseVariableValues<typeof BanRequestVariableDefinitions>;

/**
 * Creates response variables from a persisted ban request.
 *
 * @param request The persisted request.
 * @param reviewAction The human-readable action taken by a reviewer.
 * @returns The complete ban-request response-variable set.
 */
export function createBanRequestVariables(
	request: BanRequest,
	reviewAction: string | null = null
): BanRequestVariables {
	const requestedAt = new Date(request.requested_at);
	const expiresAt = request.expires_at ? new Date(request.expires_at) : null;
	const resolvedAt = request.resolved_at ? new Date(request.resolved_at) : null;
	const expiresTimestamp = expiresAt ? Math.floor(expiresAt.getTime() / 1_000) : null;

	return {
		ban_request_id: request.id,
		ban_request_status: request.status,
		ban_request_is_accepted: request.status === BanRequestStatus.Accepted,
		ban_request_is_denied: request.status === BanRequestStatus.Denied,
		ban_request_is_disregarded: request.status === BanRequestStatus.Disregarded,
		ban_request_reason: breakNullableMassMentions(request.reason),
		ban_request_requested_at: requestedAt.toISOString(),
		ban_request_requested_timestamp: Math.floor(requestedAt.getTime() / 1_000),
		ban_request_expires_at: expiresAt?.toISOString() ?? null,
		ban_request_expires_timestamp: expiresTimestamp,
		ban_request_expires_in: expiresTimestamp ? `<t:${expiresTimestamp}:R>` : null,
		ban_request_is_permanent: expiresAt === null,
		ban_request_target_timed_out: request.target_timed_out,
		ban_request_review_message_id: request.review_message_id,
		ban_request_review_action: reviewAction,
		ban_request_review_reason: breakNullableMassMentions(request.review_reason),
		ban_request_resolved_at: resolvedAt?.toISOString() ?? null,
		ban_request_resolved_timestamp: resolvedAt
			? Math.floor(resolvedAt.getTime() / 1_000)
			: null,
		ban_request_infraction_id: request.infraction_id
	};
}
