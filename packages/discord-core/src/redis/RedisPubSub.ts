import { RedisGateway, type RelayPublication } from "./RedisGateway.js";

/**
 * Delivers live dispatches over Redis Pub/Sub without retaining them.
 *
 * Every frame for a shard shares one channel, so dispatches, lifecycle notifications, and
 * heartbeat watermarks arrive in publication order. A worker that loses its connection restores
 * a fresh checkpoint; dispatches published while it was disconnected are not re-executed.
 */
export class RedisPubSub extends RedisGateway {
	/**
	 * Publishes any frame on the shard's live channel while this relay owns the shard.
	 *
	 * @param data The frame and its publisher's lease token.
	 * @returns No retained cursor; Pub/Sub does not persist dispatches.
	 */
	public async publish(data: RelayPublication): Promise<undefined> {
		await this.publishLive(data);
	}

	/**
	 * The base adapter owns and closes the Pub/Sub subscription.
	 */
	protected stopDelivery(): void {
		// The shared connection cleanup owns the only delivery subscription.
	}
}
