/**
 * Where the bot lists the servers that read custom statuses, each scored by when it last said so.
 *
 * @param namespace The gateway's namespace.
 * @returns The key.
 */
export function statusServersKey(namespace: string): string {
	return `${namespace}:statuses:guilds`;
}

/**
 * Where the relay says it reads statuses, so the bot knows they can arrive.
 *
 * @param namespace The gateway's namespace.
 * @returns The key.
 */
export function statusRelayKey(namespace: string): string {
	return `${namespace}:statuses:relay`;
}

/**
 * Where the relay counts the statuses it left out, by server, for a UTC day.
 *
 * @param namespace The gateway's namespace.
 * @param day The day, such as "2026-12-04".
 * @returns The key.
 */
export function droppedStatusesKey(namespace: string, day: string): string {
	return `${namespace}:statuses:dropped:${day}`;
}

/**
 * How often the list of servers is read, in milliseconds.
 */
export const STATUS_REFRESH_MS = 30_000;

/**
 * How long a server stays listed after it last said so, in milliseconds.
 */
export const STATUS_FRESH_MS = 90_000;

/**
 * How long counts of left-out statuses are kept, in seconds.
 */
export const DROPPED_KEPT_SECONDS = 15 * 86_400;

/**
 * The activity ID of a status that changed from another.
 */
export const STATUS_CHANGED = "changed";

/**
 * The activity ID of a status first seen.
 */
export const STATUS_SHOWN = "custom";
