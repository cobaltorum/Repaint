import {
	MessageDeletionSource,
	MessageReportAutoReason,
	MessageReportStatus,
	type MessageReport
} from "@repaint/database";

import type { ResponseVariableDefinitions, ResponseVariableValues } from "../Types.js";
import {
	breakMassMentions,
	breakNullableMassMentions,
	fitQuotedBudget,
	shareTextBudget
} from "./Utils.js";

/**
 * The characters a report card's quoted messages share: the reported message, its latest edit, and
 * the message it replies to.
 */
const QUOTED_BUDGET = 1_800;

/**
 * The most characters any one quoted message has.
 */
const MOST_QUOTED = 1_024;

/** Variables describing one persisted message report and its review state. */
export const MessageReportVariableDefinitions = {
	message_report_id: {
		type: "string",
		description: "The database ID of the message report.",
		example: "123456789012345678"
	},
	message_report_status: {
		type: "string",
		description: "The current status of the message report.",
		example: "Pending"
	},
	message_report_review_action: {
		type: "string",
		description: "The human-readable action taken on the report.",
		example: "Resolved",
		nullable: true
	},
	message_report_message_id: {
		type: "string",
		description: "The Discord ID of the reported message.",
		example: "123456789012345678"
	},
	message_report_channel_id: {
		type: "string",
		description: "The Discord ID of the reported message's channel.",
		example: "123456789012345678"
	},
	message_report_message_url: {
		type: "string",
		description: "The URL of the reported message.",
		example: "https://discord.com/channels/123/456/789"
	},
	message_report_message_content: {
		type: "string",
		description: "The stored content of the reported message.",
		example: "Example message content.",
		nullable: true
	},
	message_report_message_display: {
		type: "string",
		description:
			"The message's content and attachments, shortened so the card's quoted messages fit together.",
		example: "Example message content.\nhttps://cdn.discordapp.com/attachments/example.png"
	},
	message_report_message_deleter: {
		type: "string",
		description:
			'Who deleted the reported message, as a mention or a phrase such as "its author or a bot", or null while it isn\'t deleted.',
		example: "<@123456789012345678>",
		nullable: true
	},
	message_report_message_deleted_by_moderator: {
		type: "boolean",
		description:
			"Whether a moderator deleted the reported message, in Discord or through Repaint.",
		example: false
	},
	message_report_reference_deleter: {
		type: "string",
		description:
			"Who deleted the message it replies to, as a mention or a phrase, or null while it isn't deleted.",
		example: "its author or a bot",
		nullable: true
	},
	message_report_message_edited: {
		type: "boolean",
		description: "Whether the reported message was edited while its report waited.",
		example: true
	},
	message_report_edited_content: {
		type: "string",
		description:
			"The reported message's latest edit, made while its report waited, shortened so the card's quoted messages fit together.",
		example: "Edited message content.",
		nullable: true
	},
	message_report_edited_at: {
		type: "string",
		description: "The ISO timestamp of the reported message's latest edit.",
		example: "2026-10-20T12:05:00.000Z",
		nullable: true
	},
	message_report_edited_timestamp: {
		type: "number",
		description: "The Unix timestamp of the reported message's latest edit.",
		example: 1_792_496_300,
		nullable: true
	},
	message_report_attachment_urls: {
		type: "string",
		description: "A newline-separated list of attachments on the reported message.",
		example: "https://cdn.discordapp.com/attachments/example.png",
		nullable: true
	},
	message_report_message_created_at: {
		type: "string",
		description: "The ISO timestamp at which the reported message was created.",
		example: "2026-10-20T12:00:00.000Z"
	},
	message_report_message_created_timestamp: {
		type: "number",
		description: "The Unix timestamp at which the reported message was created.",
		example: 1_792_496_000
	},
	message_report_reference_id: {
		type: "string",
		description: "The Discord ID of the referenced message.",
		example: "123456789012345678",
		nullable: true
	},
	message_report_reference_author_id: {
		type: "string",
		description: "The Discord ID of the referenced message's author.",
		example: "123456789012345678",
		nullable: true
	},
	message_report_reference_url: {
		type: "string",
		description: "The URL of the referenced message.",
		example: "https://discord.com/channels/123/456/789",
		nullable: true
	},
	message_report_reference_content: {
		type: "string",
		description: "The stored content of the referenced message.",
		example: "Earlier message content.",
		nullable: true
	},
	message_report_reference_display: {
		type: "string",
		description:
			"The message the reported message replies to, shortened so the card's quoted messages fit together.",
		example: "Earlier message content.",
		nullable: true
	},
	message_report_reference_attachment_urls: {
		type: "string",
		description: "A newline-separated list of attachments on the referenced message.",
		example: "https://cdn.discordapp.com/attachments/reference.png",
		nullable: true
	},
	message_report_reference_created_at: {
		type: "string",
		description: "The ISO timestamp at which the referenced message was created.",
		example: "2026-10-20T11:55:00.000Z",
		nullable: true
	},
	message_report_reference_created_timestamp: {
		type: "number",
		description: "The Unix timestamp at which the referenced message was created.",
		example: 1_792_495_700,
		nullable: true
	},
	message_report_reason: {
		type: "string",
		description: "The reason supplied with the report.",
		example: "This message breaks the server rules.",
		nullable: true
	},
	message_report_reported_at: {
		type: "string",
		description: "The ISO timestamp at which the report was submitted.",
		example: "2026-10-20T12:05:00.000Z"
	},
	message_report_reported_timestamp: {
		type: "number",
		description: "The Unix timestamp at which the report was submitted.",
		example: 1_792_496_300
	},
	message_report_auto_disregard_at: {
		type: "string",
		description: "The ISO timestamp at which an untouched report expires.",
		example: "2026-10-27T12:05:00.000Z",
		nullable: true
	},
	message_report_auto_disregard_timestamp: {
		type: "number",
		description: "The Unix timestamp at which an untouched report expires.",
		example: 1_793_101_500,
		nullable: true
	},
	message_report_primary_reporter_id: {
		type: "string",
		description: "The Discord ID of the first reporter.",
		example: "123456789012345678"
	},
	message_report_reporter_mentions: {
		type: "string",
		description: "A newline-separated list of every reporter mention.",
		example: "<@123456789012345678>\n<@234567890123456789>"
	},
	message_report_reporter_count: {
		type: "number",
		description: "The number of unique members who reported the message.",
		example: 2
	},
	message_report_review_message_id: {
		type: "string",
		description: "The Discord ID of the webhook review message.",
		example: "123456789012345678",
		nullable: true
	},
	message_report_review_channel_id: {
		type: "string",
		description: "The Discord ID of the channel containing the webhook review message.",
		example: "123456789012345678",
		nullable: true
	},
	message_report_message_deleted: {
		type: "boolean",
		description: "Whether the reported message was deleted through the review controls.",
		example: false
	},
	message_report_can_delete_message: {
		type: "boolean",
		description: "Whether the reported message is still available for deletion.",
		example: true
	},
	message_report_message_deleted_by: {
		type: "string",
		description: "The Discord ID of the moderator who deleted the reported message.",
		example: "123456789012345678",
		nullable: true
	},
	message_report_reference_deleted: {
		type: "boolean",
		description: "Whether the referenced message was deleted through the review controls.",
		example: false
	},
	message_report_can_delete_reference: {
		type: "boolean",
		description: "Whether the referenced message is still available for deletion.",
		example: true
	},
	message_report_reference_deleted_by: {
		type: "string",
		description: "The Discord ID of the moderator who deleted the referenced message.",
		example: "123456789012345678",
		nullable: true
	},
	message_report_resolved_by: {
		type: "string",
		description: "The Discord ID of the reviewer who completed the report.",
		example: "123456789012345678",
		nullable: true
	},
	message_report_resolved_at: {
		type: "string",
		description: "The ISO timestamp at which the report was completed.",
		example: "2026-10-20T12:10:00.000Z",
		nullable: true
	},
	message_report_resolved_timestamp: {
		type: "number",
		description: "The Unix timestamp at which the report was completed.",
		example: 1_792_496_600,
		nullable: true
	},
	message_report_is_pending: {
		type: "boolean",
		description: "Whether the report is waiting for review.",
		example: true
	},
	message_report_is_resolved: {
		type: "boolean",
		description: "Whether a moderator resolved the report.",
		example: false
	},
	message_report_is_disregarded: {
		type: "boolean",
		description: "Whether a moderator disregarded the report.",
		example: false
	},
	message_report_is_automatic: {
		type: "boolean",
		description: "Whether Repaint completed the report automatically.",
		example: false
	},
	message_report_closed_by_ban: {
		type: "boolean",
		description: "Whether Repaint closed the report because its author was banned.",
		example: false
	},
	message_report_closed_by_deletion: {
		type: "boolean",
		description:
			"Whether Repaint closed the report because its message was deleted, by the server's rule for that.",
		example: false
	}
} as const satisfies ResponseVariableDefinitions;

/** Runtime variables describing one persisted message report. */
export type MessageReportVariables = ResponseVariableValues<
	typeof MessageReportVariableDefinitions
>;

/**
 * Creates response variables from a persisted message report.
 *
 * @param report The persisted report.
 * @param reviewAction The human-readable action taken on the report.
 * @param mentionLength The characters of the role mentions on the same card, which the quoted
 * messages make room for.
 * @returns The complete message-report response-variable set.
 */
export function createMessageReportVariables(
	report: MessageReport,
	reviewAction: string | null = null,
	mentionLength = 0
): MessageReportVariables {
	const messageCreatedAt = new Date(report.message_created_at);
	const referenceCreatedAt = report.reference_created_at
		? new Date(report.reference_created_at)
		: null;
	const reportedAt = new Date(report.reported_at);
	const editedAt = report.message_edited_at ? new Date(report.message_edited_at) : null;
	const autoDisregardAt = report.auto_disregard_at ? new Date(report.auto_disregard_at) : null;
	const resolvedAt = report.resolved_at ? new Date(report.resolved_at) : null;
	const reporterIds = [report.reported_by, ...report.additional_reporters];
	// A part the card doesn't show is empty, so it takes nothing from the others.
	const quoted = shareTextBudget(
		{
			message: createMessageDisplay(report.message_content, report.attachment_urls),
			edit: editedAt ? createMessageDisplay(report.message_edited_content, []) : "",
			reference: !report.reference_id
				? ""
				: report.reference_author_id
					? createMessageDisplay(
							report.reference_content,
							report.reference_attachment_urls
						)
					: "*Reference details are no longer available.*"
		},
		fitQuotedBudget(QUOTED_BUDGET, mentionLength),
		MOST_QUOTED
	);

	return {
		message_report_id: report.id,
		message_report_status: report.status,
		message_report_review_action: reviewAction,
		message_report_message_id: report.message_id,
		message_report_channel_id: report.channel_id,
		message_report_message_url: report.message_url,
		message_report_message_content: breakNullableMassMentions(report.message_content),
		message_report_message_display: quoted.message,
		message_report_message_edited: editedAt !== null,
		message_report_edited_content: editedAt ? quoted.edit : null,
		message_report_edited_at: editedAt?.toISOString() ?? null,
		message_report_edited_timestamp: editedAt ? Math.floor(editedAt.getTime() / 1_000) : null,
		message_report_attachment_urls: report.attachment_urls.join("\n") || null,
		message_report_message_created_at: messageCreatedAt.toISOString(),
		message_report_message_created_timestamp: Math.floor(messageCreatedAt.getTime() / 1_000),
		message_report_reference_id: report.reference_id,
		message_report_reference_author_id: report.reference_author_id,
		message_report_reference_url: report.reference_url,
		message_report_reference_content: breakNullableMassMentions(report.reference_content),
		message_report_reference_display: report.reference_id ? quoted.reference : null,
		message_report_reference_attachment_urls:
			report.reference_attachment_urls.join("\n") || null,
		message_report_reference_created_at: referenceCreatedAt?.toISOString() ?? null,
		message_report_reference_created_timestamp: referenceCreatedAt
			? Math.floor(referenceCreatedAt.getTime() / 1_000)
			: null,
		message_report_reason: breakNullableMassMentions(report.report_reason),
		message_report_reported_at: reportedAt.toISOString(),
		message_report_reported_timestamp: Math.floor(reportedAt.getTime() / 1_000),
		message_report_auto_disregard_at: autoDisregardAt?.toISOString() ?? null,
		message_report_auto_disregard_timestamp: autoDisregardAt
			? Math.floor(autoDisregardAt.getTime() / 1_000)
			: null,
		message_report_primary_reporter_id: report.reported_by,
		message_report_reporter_mentions: reporterIds.map(id => `<@${id}>`).join("\n"),
		message_report_reporter_count: reporterIds.length,
		message_report_review_message_id: report.review_message_id,
		message_report_review_channel_id: report.review_channel_id,
		message_report_message_deleted: report.message_deleted,
		message_report_message_deleter: report.message_deleted
			? describeDeleter(report.message_deleted_source, report.message_deleted_by)
			: null,
		message_report_message_deleted_by_moderator:
			report.message_deleted_source === MessageDeletionSource.Moderator ||
			report.message_deleted_source === MessageDeletionSource.Reviewer,
		message_report_can_delete_message: !report.message_deleted,
		message_report_message_deleted_by: report.message_deleted_by,
		message_report_reference_deleted: report.reference_deleted,
		message_report_reference_deleter: report.reference_deleted
			? describeDeleter(report.reference_deleted_source, report.reference_deleted_by)
			: null,
		message_report_can_delete_reference:
			report.reference_id !== null && !report.reference_deleted,
		message_report_reference_deleted_by: report.reference_deleted_by,
		message_report_resolved_by: report.resolved_by,
		message_report_resolved_at: resolvedAt?.toISOString() ?? null,
		message_report_resolved_timestamp: resolvedAt
			? Math.floor(resolvedAt.getTime() / 1_000)
			: null,
		message_report_is_pending: report.status === MessageReportStatus.Pending,
		message_report_is_resolved: report.status === MessageReportStatus.Resolved,
		message_report_is_disregarded: report.status === MessageReportStatus.Disregarded,
		message_report_is_automatic:
			report.status === MessageReportStatus.AutoResolved ||
			report.status === MessageReportStatus.AutoDisregarded,
		message_report_closed_by_ban: report.auto_reason === MessageReportAutoReason.AuthorBanned,
		message_report_closed_by_deletion:
			report.auto_reason === MessageReportAutoReason.MessageDeleted
	};
}

/**
 * Lists a stored message's content and attachments, one per line. The card's shared budget
 * shortens it.
 *
 * @param content The stored message content.
 * @param attachmentURLs The message attachment URLs.
 * @returns The content, then each attachment.
 */
function createMessageDisplay(content: string | null, attachmentURLs: readonly string[]): string {
	const text = content?.trim() ? breakMassMentions(content.trim()) : "*No text content.*";

	return [text, ...attachmentURLs].join("\n");
}

/**
 * Says who deleted a message, for "deleted by …" on a report.
 *
 * @param source How it was deleted, or null for a report from before this was recorded.
 * @param actorId Who deleted it, when known.
 * @returns A mention, or a phrase when nobody can be named.
 */
function describeDeleter(source: MessageDeletionSource | null, actorId: string | null): string {
	const actor = actorId ? `<@${actorId}>` : null;

	switch (source) {
		case MessageDeletionSource.Repaint:
			return "Repaint";
		case MessageDeletionSource.Reviewer:
		case MessageDeletionSource.Moderator:
			return actor ?? "a moderator";
		case MessageDeletionSource.Bot:
			return actor ?? "a bot";
		case MessageDeletionSource.Ban:
			return actor ? `a ban from ${actor}` : "a ban";
		case MessageDeletionSource.Author:
			return "its author or a bot";
		case MessageDeletionSource.Unknown:
			return "an unknown source";
		case null:
			return actor ?? "an unknown source";
	}
}
