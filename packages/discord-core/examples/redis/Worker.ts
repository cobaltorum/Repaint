import { Events, GatewayEvents, Client } from "@repaint/discord-core";
import { RedisPubSub } from "@repaint/discord-core/redis";
import { Redis } from "ioredis";

const token = process.env.DISCORD_TOKEN;
const url = process.env.REDIS_URL;
if (!token || !url) throw new Error("Set DISCORD_TOKEN and REDIS_URL.");

const redis = new Redis(url);
const client = new Client({
	gateway: new RedisPubSub({ redis, namespace: "example-bot", shardIds: [0] })
});

client.on(Events.Ready, () => console.log("Worker cache synchronized."));
client.on(GatewayEvents.GatewayDisconnect, event =>
	console.log("Gateway unavailable:", event.reason)
);
client.on(GatewayEvents.GatewayError, event =>
	console.error("Gateway transport error:", event.error)
);
client.on(Events.MessageCreate, message => console.log("Received message", message.id));

/**
 * Stops this worker without closing the relay's Discord connections.
 */
async function shutdown(): Promise<void> {
	await client.destroy();
	redis.disconnect();
}

process.once("SIGINT", () => void shutdown());
process.once("SIGTERM", () => void shutdown());

try {
	await client.login(token);
} catch (error) {
	await shutdown();
	throw error;
}
