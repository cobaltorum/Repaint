import type { GatewayIntentBits } from "@discordjs/core";
import type { WebSocketManagerOptions } from "@discordjs/ws";

import type { ShardAssignment } from "./Types.js";

/**
 * Combines configured intents into the bitfield sent to Discord.
 *
 * @param intents The configured intents, if any.
 * @returns The intent bitfield, or undefined when no intents were configured.
 */
export function resolveIntents(intents: GatewayIntentBits[] | undefined): number | undefined {
	return intents?.reduce((bitfield, intent) => bitfield | intent, 0);
}

/**
 * Expands configured shard IDs into an explicit list.
 *
 * @param shardIds An explicit list, an inclusive range, or nothing.
 * @returns The listed shard IDs, or undefined when the gateway should choose them.
 */
export function resolveShardIds(
	shardIds: WebSocketManagerOptions["shardIds"] | undefined
): number[] | undefined {
	if (!shardIds) return undefined;
	if (Array.isArray(shardIds)) return shardIds;

	const length = shardIds.end - shardIds.start + 1;
	return Array.from({ length }, (_, index) => shardIds.start + index);
}

/**
 * Checks that a gateway declared unique shard IDs within its total shard count.
 *
 * @param assignment The shard IDs and total shard count declared by a gateway.
 * @throws Error If the shard count or any shard ID is invalid.
 */
export function validateShardAssignment(assignment: ShardAssignment): void {
	const { shardIds, shardCount } = assignment;

	const hasValidShardCount = Number.isSafeInteger(shardCount) && shardCount > 0;
	const hasUniqueShardIds = shardIds.length > 0 && new Set(shardIds).size === shardIds.length;
	const hasShardIdsInRange = shardIds.every(
		shardId => Number.isSafeInteger(shardId) && shardId >= 0 && shardId < shardCount
	);

	if (!hasValidShardCount || !hasUniqueShardIds || !hasShardIdsInRange) {
		throw new Error("The gateway supplied an invalid shard assignment.");
	}
}
