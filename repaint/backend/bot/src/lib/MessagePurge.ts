import { Snowflake } from "@discordjs/core";
import { DiscordSnowflake } from "@sapphire/snowflake";
import { Message } from "@lib/MessageStore.js";
import { byModerator, AuditLog } from "@lib/AuditLog.js";
import { isDiscordNotFoundError, captureError } from "@lib/Utils.js";
import { client } from "@root/Runtime.js";
import { MessageManager } from "@lib/Messages.js";
import { MessageDeletionGuard, MessageDeletions } from "@lib/MessageDeletions.js";

/**
 * The outcome of deleting recent messages for a quick action.
 */
export interface PurgeResult {
	/**
	 * The requested number of messages.
	 */
	readonly requested: number;

	/**
	 * The number of messages successfully deleted.
	 */
	readonly deleted: number;

	/**
	 * IDs successfully deleted, including messages without stored snapshots.
	 */
	readonly deletedIds: readonly Snowflake[];

	/**
	 * The number of attempted deletions that failed.
	 */
	readonly failed: number;

	/**
	 * Stored snapshots of successfully deleted messages; uncaptured messages are omitted.
	 */
	readonly messages: Message[];
}

/**
 * Data required to delete recent messages from one author.
 */
export interface PurgeOptions {
	/**
	 * The guild containing the messages.
	 */
	readonly guildId: Snowflake;

	/**
	 * The channel containing the messages.
	 */
	readonly channelId: Snowflake;

	/**
	 * The author whose messages should be deleted.
	 */
	readonly authorId: Snowflake;

	/**
	 * The message that caused the purge, deleted along with the author's latest, or null for
	 * only their latest.
	 */
	readonly triggerMessageId: Snowflake | null;

	/**
	 * The maximum number of messages to delete.
	 */
	readonly amount: number;

	/**
	 * The Discord audit-log reason.
	 */
	readonly reason: string;
	/**
	 * The member who asked Repaint to delete the messages, named on reports about them.
	 */
	readonly actorId: Snowflake;
}

/**
 * Captured messages selected by a purge command or quick action.
 */
export interface PurgeDeletionOptions {
	/**
	 * The guild containing the selected messages.
	 */
	readonly guildId: Snowflake;

	/**
	 * The channel in which every deletion will be attempted.
	 */
	readonly channelId: Snowflake;

	/**
	 * Message IDs selected before deletion, without duplicates.
	 */
	readonly messageIds: readonly Snowflake[];

	/**
	 * Detached snapshots used to build a transcript of successful deletions.
	 */
	readonly messages: readonly Message[];

	/**
	 * The number of messages originally requested.
	 */
	readonly requested: number;

	/**
	 * The Discord audit-log reason.
	 */
	readonly reason: string;
	/**
	 * The member who asked Repaint to delete the messages, named on reports about them.
	 */
	readonly actorId: Snowflake;
}

/**
 * Discord rejects bulk deletion for messages at least fourteen days old.
 */
const MaximumBulkDeleteAge = 14 * 24 * 60 * 60 * 1_000;

/**
 * Discord accepts at most one hundred messages in a bulk deletion.
 */
const MaximumBulkDeleteSize = 100;

/**
 * Deletes recent messages using bulk deletion where Discord permits it.
 *
 * @param options The purge request.
 * @returns The number of requested, deleted, and failed messages.
 */
export async function purgeMessages(options: PurgeOptions): Promise<PurgeResult> {
	const messages = await MessageManager.findRecentByAuthor(
		options.guildId,
		options.channelId,
		options.authorId,
		options.amount
	);
	const ids = messages
		.map(message => message.id)
		.filter(messageId => messageId !== options.triggerMessageId);

	if (options.triggerMessageId) ids.unshift(options.triggerMessageId);
	ids.length = Math.min(ids.length, options.amount);

	const snapshots = new Map(messages.map(message => [message.id, message]));
	if (options.triggerMessageId && !snapshots.has(options.triggerMessageId)) {
		const trigger = await MessageManager.get(options.guildId, options.triggerMessageId);
		if (trigger?.channel_id === options.channelId) snapshots.set(trigger.id, trigger);
	}

	return deletePurgeMessages({
		guildId: options.guildId,
		channelId: options.channelId,
		messageIds: ids,
		messages: [...snapshots.values()],
		requested: options.amount,
		reason: options.reason,
		actorId: options.actorId
	});
}

/**
 * Deletes a captured selection without changing which messages were selected.
 * Messages at least fourteen days old are excluded. Only a lone eligible message uses
 * individual deletion; a failed bulk request rejects without retries or fallback.
 *
 * @param data - The selected IDs, captured snapshots, and deletion context.
 * @returns Successful counts and only the snapshots of successfully deleted messages.
 * @throws The first bulk deletion error, after recording any earlier successful batches.
 */
export async function deletePurgeMessages(data: PurgeDeletionOptions): Promise<PurgeResult> {
	const ids = [...new Set(data.messageIds)];
	const snapshots = new Map(data.messages.map(message => [message.id, message]));

	const reservation = MessageDeletionGuard.reserve({
		guildId: data.guildId,
		channelId: data.channelId,
		messageIds: ids.filter(id => isBulkDeletable(id))
	});

	const recent = reservation.messageIds;
	const deleted: string[] = [];

	// Reports about these messages name the moderator, not their authors.
	MessageDeletions.announce(recent, data.actorId);
	let failed = 0;
	let handled = false;

	try {
		if (recent.length === 1) {
			const succeeded = await deletePurgeMessage({
				guildId: data.guildId,
				channelId: data.channelId,
				messageId: recent[0]!,
				reason: data.reason
			});

			if (succeeded) deleted.push(recent[0]!);
			else failed = 1;
		} else {
			let index = 0;

			while (index < recent.length) {
				const remaining = recent.length - index;
				// Leave two messages for the last batch instead of creating a singleton.
				const size =
					remaining === MaximumBulkDeleteSize + 1
						? MaximumBulkDeleteSize - 1
						: Math.min(remaining, MaximumBulkDeleteSize);
				const batch = recent.slice(index, index + size);

				await client.bulkDeleteChannelMessages(data.channelId, batch, {
					reason: data.reason
				});

				deleted.push(...batch);
				index += size;
			}
		}

		handled = failed === 0;
	} finally {
		MessageDeletionGuard.finish({ reservation, handled });
		MessageDeletions.retract(recent.filter(id => !deleted.includes(id)));

		if (deleted.length) {
			AuditLog.record({
				guildId: data.guildId,
				action: "messages_purged",
				actor: byModerator(data.actorId),
				channelId: data.channelId,
				count: deleted.length,
				reason: data.reason
			});

			await MessageManager.markDeleted(data.guildId, deleted).catch(error => {
				captureError(error, "Could not mark purged messages as deleted.", {
					component: "messages",
					guildId: data.guildId,
					channelId: data.channelId,
					messageIds: deleted
				});
			});
		}
	}

	return {
		requested: data.requested,
		deletedIds: deleted,
		deleted: deleted.length,
		failed,
		messages: deleted.flatMap(id => {
			const message = snapshots.get(id);
			return message ? [message] : [];
		})
	};
}

/**
 * Checks the snowflake timestamp against the fourteen-day bulk deletion boundary.
 *
 * @param messageId - The message ID from stored or fetched history.
 * @returns Whether the message is younger than fourteen days.
 */
export function isBulkDeletable(messageId: Snowflake): boolean {
	return Date.now() - DiscordSnowflake.timestampFrom(messageId) < MaximumBulkDeleteAge;
}

/**
 * Deletes one message and treats an already-missing message as complete.
 *
 * @param data The guild, channel, message, and audit-log reason.
 * @returns Whether the message is now absent.
 */
async function deletePurgeMessage(
	data: Pick<PurgeOptions, "guildId" | "channelId" | "reason"> & {
		messageId: Snowflake;
	}
): Promise<boolean> {
	const { guildId, channelId, messageId, reason } = data;

	try {
		await client.deleteChannelMessage(channelId, messageId, { reason });
		return true;
	} catch (error) {
		if (isDiscordNotFoundError(error)) return true;

		captureError(error, "Delete a message during a purge.", {
			guildId,
			channelId
		});

		return false;
	}
}
