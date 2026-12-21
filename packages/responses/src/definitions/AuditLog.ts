import { defineResponses } from "../responses/Define.js";
import { BanRequestVariableDefinitions } from "../responses/variables/BanRequests.js";
import { InfractionVariableDefinitions } from "../responses/variables/Infractions.js";

import {
	ExecutorMemberVariableDefinitions,
	ReviewerMemberVariableDefinitions
} from "../responses/variables/Members.js";

import { RequesterUserVariableDefinitions } from "../responses/variables/Users.js";

/** What a punishment's audit log reason can name: the infraction and who gave it. */
const PunishmentVariables = {
	...InfractionVariableDefinitions,
	...ExecutorMemberVariableDefinitions
};

/** The reason Discord's audit log shows for a punishment, as Repaint has always written it. */
const PUNISHMENT_REASON =
	"ID: ${infraction_id} | Issued by @${executor_username}(${executor_id}) - {{#if infraction_reason}}${infraction_reason}{{else}}No reason provided.{{/if}}";

/**
 * Builds the audit log reason of one punishment.
 *
 * @param label The readable name of the response.
 * @returns The response definition.
 */
function punishment(label: string) {
	return {
		label,
		type: "normal",
		format: "text",
		variables: PunishmentVariables,
		default: { content: [PUNISHMENT_REASON] }
	} as const;
}

/** The reasons Repaint writes in Discord's audit log when it acts on a member. */
export const AuditLogResponseDefinitions = defineResponses({
	"audit_log.ban": punishment("Audit Log Ban"),
	"audit_log.kick": punishment("Audit Log Kick"),
	"audit_log.mute": punishment("Audit Log Mute"),
	"audit_log.unban": punishment("Audit Log Unban"),
	"audit_log.unmute": punishment("Audit Log Unmute"),

	"audit_log.ban_request_ban": {
		label: "Audit Log Ban Request Ban",
		type: "normal",
		format: "text",
		variables: {
			...InfractionVariableDefinitions,
			...BanRequestVariableDefinitions,
			...ReviewerMemberVariableDefinitions,
			...RequesterUserVariableDefinitions
		},
		default: {
			content: [
				"ID: ${infraction_id} | Issued by @${reviewer_username}(${reviewer_id}) - {{#if infraction_reason}}${infraction_reason}{{else}}No reason provided.{{/if}}"
			]
		}
	},

	"audit_log.ban_request_timeout": {
		label: "Audit Log Ban Request Timeout",
		type: "normal",
		format: "text",
		variables: {
			...BanRequestVariableDefinitions,
			...RequesterUserVariableDefinitions
		},
		default: {
			content: [
				"Ban request ${ban_request_id} by @${requester_username} (${requester_id}) is waiting for review."
			]
		}
	},

	"audit_log.mute_expiration": {
		label: "Audit Log Mute Expiration",
		type: "normal",
		format: "text",
		variables: PunishmentVariables,
		default: {
			content: [
				"Infraction ${infraction_id} expiration updated by @${executor_username} (${executor_id})."
			]
		}
	},

	"audit_log.punishment_undone": {
		label: "Audit Log Punishment Undone",
		type: "normal",
		format: "text",
		variables: PunishmentVariables,
		default: {
			content: [
				"Infraction ${infraction_id} deleted and punishment undone by @${executor_username} (${executor_id})."
			]
		}
	}
});
