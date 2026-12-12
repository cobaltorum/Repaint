import type { Redis } from "ioredis";

/**
 * Fails the calling script unless the caller still owns the shard lease.
 *
 * KEYS[1] is the lease key and ARGV[1] the caller's owner token.
 */
const OWNER_GUARD =
	"if redis.call('GET', KEYS[1]) ~= ARGV[1] then return redis.error_reply('Gateway shard lease lost') end";

const PUBLISH_IF_OWNER_SCRIPT = `${OWNER_GUARD} return redis.call('PUBLISH', ARGV[2], ARGV[3])`;

const APPEND_IF_OWNER_SCRIPT = `${OWNER_GUARD} return redis.call('XADD', KEYS[2], 'MAXLEN', '~', ARGV[2], '*', 'data', ARGV[3])`;

const STORE_IF_OWNER_SCRIPT = `${OWNER_GUARD} return redis.call('SET', KEYS[2], ARGV[2], 'PX', ARGV[3])`;

const REFRESH_IF_OWNER_SCRIPT = `${OWNER_GUARD} return redis.call('PEXPIRE', KEYS[2], ARGV[2])`;

const RENEW_LEASE_SCRIPT =
	"if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end return redis.call('PEXPIRE', KEYS[1], ARGV[2])";

const RELEASE_LEASE_SCRIPT =
	"if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) end return 0";

/**
 * A relay's claim on one shard. Every write a relay makes is fenced by this claim.
 */
export interface ShardLease {
	/**
	 * The Redis key holding the current owner token.
	 */
	key: string;

	/**
	 * The token identifying this relay process.
	 */
	owner: string;
}

/**
 * Claims an unowned shard lease.
 *
 * @param redis The relay's publisher connection.
 * @param lease The shard lease to claim.
 * @param ttlMs The lease duration, in milliseconds.
 * @returns Whether the lease was free and is now held by this owner.
 */
export async function acquireLease(
	redis: Redis,
	lease: ShardLease,
	ttlMs: number
): Promise<boolean> {
	const result = await redis.set(lease.key, lease.owner, "PX", ttlMs, "NX");
	return result === "OK";
}

/**
 * Extends a lease this owner still holds.
 *
 * @param redis The relay's publisher connection.
 * @param lease The shard lease to extend.
 * @param ttlMs The new lease duration, in milliseconds.
 * @returns Whether this owner still held the lease.
 */
export async function renewLease(redis: Redis, lease: ShardLease, ttlMs: number): Promise<boolean> {
	const result = await redis.eval(RENEW_LEASE_SCRIPT, 1, lease.key, lease.owner, ttlMs);
	return result === 1;
}

/**
 * Releases a lease only when this owner still holds it.
 *
 * @param redis The relay's publisher connection.
 * @param lease The shard lease to release.
 */
export async function releaseLease(redis: Redis, lease: ShardLease): Promise<void> {
	await redis.eval(RELEASE_LEASE_SCRIPT, 1, lease.key, lease.owner);
}

/**
 * Checks whether this owner currently holds a lease.
 *
 * @param redis The relay's publisher connection.
 * @param lease The shard lease to inspect.
 * @returns Whether the stored owner token matches.
 */
export async function isLeaseHeld(redis: Redis, lease: ShardLease): Promise<boolean> {
	return (await redis.get(lease.key)) === lease.owner;
}

/**
 * Publishes a message only while the lease is held.
 *
 * @param redis The relay's publisher connection.
 * @param lease The shard lease fencing the write.
 * @param channel The Pub/Sub channel receiving the message.
 * @param message The serialized message.
 * @throws Error If another relay owns the shard.
 */
export async function publishIfOwner(
	redis: Redis,
	lease: ShardLease,
	channel: string,
	message: string
): Promise<void> {
	await redis.eval(PUBLISH_IF_OWNER_SCRIPT, 1, lease.key, lease.owner, channel, message);
}

/**
 * Appends a stream entry only while the lease is held.
 *
 * @param redis The relay's publisher connection.
 * @param lease The shard lease fencing the write.
 * @param data The stream key, its approximate retention bound, and the serialized entry.
 * @returns The appended stream entry ID.
 * @throws Error If another relay owns the shard.
 */
export async function appendIfOwner(
	redis: Redis,
	lease: ShardLease,
	data: { stream: string; maxLength: number; message: string }
): Promise<string> {
	const streamId = await redis.eval(
		APPEND_IF_OWNER_SCRIPT,
		2,
		lease.key,
		data.stream,
		lease.owner,
		data.maxLength,
		data.message
	);

	if (typeof streamId !== "string") throw new Error("XADD returned an unexpected reply.");
	return streamId;
}

/**
 * Writes an expiring value only while the lease is held.
 *
 * @param redis The relay's publisher connection.
 * @param lease The shard lease fencing the write.
 * @param data The key, serialized value, and expiry in milliseconds.
 * @throws Error If another relay owns the shard.
 */
export async function storeIfOwner(
	redis: Redis,
	lease: ShardLease,
	data: { key: string; value: string; ttlMs: number }
): Promise<void> {
	await redis.eval(
		STORE_IF_OWNER_SCRIPT,
		2,
		lease.key,
		data.key,
		lease.owner,
		data.value,
		data.ttlMs
	);
}

/**
 * Extends an expiring value only while the lease is held.
 *
 * @param redis The relay's publisher connection.
 * @param lease The shard lease fencing the write.
 * @param data The key and its new expiry in milliseconds.
 * @returns Whether the value still existed.
 * @throws Error If another relay owns the shard.
 */
export async function refreshIfOwner(
	redis: Redis,
	lease: ShardLease,
	data: { key: string; ttlMs: number }
): Promise<boolean> {
	const result = await redis.eval(
		REFRESH_IF_OWNER_SCRIPT,
		2,
		lease.key,
		data.key,
		lease.owner,
		data.ttlMs
	);

	return result === 1;
}
