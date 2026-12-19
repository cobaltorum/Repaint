/**
 * Picks the partition a request belongs to.
 *
 * @param request The parsed request.
 * @param partitionCount How many partitions the service is split into.
 * @returns A partition index from 0 to partitionCount - 1.
 */
export type Router<Request> = (request: Request, partitionCount: number) => number;

/**
 * Routes by a Discord snowflake using Discord's shard formula, `(id >> 22) % shardCount`.
 *
 * @param key Reads the snowflake, such as a guild ID, from the request.
 * @returns A router sending each request to the shard that owns the snowflake.
 */
export function snowflakeShard<Request>(key: (request: Request) => string): Router<Request> {
	return (request, partitionCount) =>
		Number((BigInt(key(request)) >> 22n) % BigInt(partitionCount));
}

/**
 * Routes by any string, using a 32-bit FNV-1a hash of its UTF-8 bytes.
 *
 * @param key Reads the routing key from the request.
 * @returns A router that sends equal keys to the same partition.
 */
export function hashPartition<Request>(key: (request: Request) => string): Router<Request> {
	return (request, partitionCount) => {
		let hash = 0x811c9dc5;
		for (const byte of new TextEncoder().encode(key(request))) {
			hash ^= byte;
			hash = Math.imul(hash, 0x01000193) >>> 0;
		}
		return hash % partitionCount;
	};
}
