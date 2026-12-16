import { pluginNamespace } from "@repaint/plugins";
import { createRpcClient } from "@repaint/rpc";
import { RedisTransport } from "@repaint/rpc/redis";
import pino from "pino";

import { createApp } from "./App.js";
import { env } from "./Env.js";

/**
 * The API's logger. Keys are never written.
 */
const log = pino({ name: "repaint-api", redact: ["key", "*.key", "authorization"] });

/**
 * Asks the bot, through the plugin calls' own namespace.
 */
const client = createRpcClient({
	transport: new RedisTransport({
		url: env.PLUGIN_REDIS_URL,
		onError: error => log.error({ err: error }, "Redis failed.")
	}),
	namespace: pluginNamespace(env.DISCORD_CLIENT_ID),
	maxPending: 256
});

await client.connect();

const server = createApp({
	send: (contract, request) => client.send(contract, request),
	now: () => Date.now(),
	trustedProxies: env.API_TRUSTED_PROXIES,
	addressHeader: env.API_ADDRESS_HEADER,
	addressLimit: env.API_ADDRESS_LIMIT,
	onError: error => log.error({ err: error }, "A plugin call failed.")
}).server();

server.listen(env.API_PORT, () => log.info({ port: env.API_PORT }, "The Plugin API is listening."));

for (const signal of ["SIGINT", "SIGTERM"] as const)
	process.once(signal, () => {
		server.close(() => void client.close().finally(() => process.exit(0)));
		server.closeIdleConnections();
		setTimeout(() => process.exit(0), 10_000).unref();
	});
