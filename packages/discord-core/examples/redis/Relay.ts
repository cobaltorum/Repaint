import { GatewayIntentBits } from "@discordjs/core";
import { GatewayEvents, WebSocketManager } from "@repaint/discord-core";
import { GatewayRelay, RedisPubSub } from "@repaint/discord-core/redis";
import { Redis } from "ioredis";

const token = process.env.DISCORD_TOKEN;
const url = process.env.REDIS_URL;
if (!token || !url) throw new Error("Set DISCORD_TOKEN and REDIS_URL.");

const redis = new Redis(url);
const relay = new GatewayRelay({
	gateway: new WebSocketManager(),
	transport: new RedisPubSub({ redis, namespace: "example-bot" }),
	intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages],
	shardIds: [0],
	shardCount: 1
});

/**
 * Releases shard ownership before stopping the example process.
 */
async function shutdown(): Promise<void> {
	await relay.destroy();
	redis.disconnect();
}

relay.on(GatewayEvents.GatewayError, event => {
	console.error("Gateway relay stopped:", event.error);
	process.exitCode = 1;
	void shutdown();
});
process.once("SIGINT", () => void shutdown());
process.once("SIGTERM", () => void shutdown());

try {
	await relay.login(token);
} catch (error) {
	await shutdown();
	throw error;
}
