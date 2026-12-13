import { Collection } from "@discordjs/collection";
import { AuditLogEvent } from "@discordjs/core";
import { DB } from "@repaint/database";
import { createMicroservice } from "@repaint/rpc";
import { PLUGIN_SERVICE, pluginNamespace } from "@repaint/plugins";
import { RedisTransport } from "@repaint/rpc/redis";
import { r2FromEnv } from "@repaint/storage";
import { Redis } from "ioredis";
import { Kysely } from "kysely";
import { PostgresJSDialect } from "kysely-postgres-js";
import { Client } from "@repaint/discord-core";
import { RedisStream } from "@repaint/discord-core/redis";
import postgres from "postgres";
import pino, { Logger } from "pino";
import { env, Env } from "./Env.js";
import { getApplicationIdFromToken } from "@lib/Utils.js";
import { AutomodClient } from "@lib/AutomodClient.js";
import { Command } from "@handlers/Commands.js";

/**
 * The base gateway Redis connection. The transport only opens duplicates of it,
 * so it stays lazy and never connects itself.
 */
export const gatewayRedis = new Redis(env.GATEWAY_REDIS_URL, { lazyConnect: true });

/**
 * The shards this process consumes.
 */
export const shardIds: readonly number[] = Array.from(
	{ length: env.SHARD_COUNT },
	(_, shardId) => shardId
);

/**
 * The process-wide Discord API client. Gateway events arrive from the gateway relay
 * service through Redis; intents are configured on the relay.
 */
export const client = new Client({
	gateway: new RedisStream({
		redis: gatewayRedis,
		namespace: env.GATEWAY_NAMESPACE,
		shardIds: [...shardIds]
	}),
	state: {
		messages: { strategy: "None" },
		// Only message deletions are read back, to work out who deleted a reported message.
		auditLogEntries: {
			strategy: "LRU",
			ttl: 5 * 60 * 1000,
			filter: entry => entry.actionType === AuditLogEvent.MessageDelete
		}
	}
});

/**
 * The PostgreSQL connection shared by typed queries and configuration listeners.
 */
export const postgresConnection = postgres(env.DATABASE_URL);

/**
 * The process-wide typed database client.
 */
export const database = new Kysely<DB>({
	dialect: new PostgresJSDialect({ postgres: postgresConnection })
});

/**
 * The process-wide connection to the machine-local automoderation service.
 */
export const automod = new AutomodClient();

/**
 * The R2 bucket that saved transcript media lives in, or null when R2 isn't configured.
 */
export const r2 = r2FromEnv(env);

/**
 * Built-in command instances published by the command manager after discovery.
 */
export const commandRegistry = new Collection<string, Command>();

/**
 * The Redis shared with the dashboard, or null when the dashboard isn't configured. It carries
 * the dashboard's calls, and holds save locks and the webhook cache.
 */
export const dashboardRedis = env.DASHBOARD_REDIS_URL
	? new Redis(env.DASHBOARD_REDIS_URL, {
			lazyConnect: true,
			enableOfflineQueue: false,
			autoResendUnfulfilledCommands: false,
			maxRetriesPerRequest: 1,
			connectTimeout: 10_000
		}).on("error", error =>
			log.error({ err: error, component: "dashboard" }, "Dashboard Redis failed.")
		)
	: null;

/**
 * Answers the dashboard's calls for the guilds on this process's shards, or null when the
 * dashboard isn't configured. Handlers are registered in `src/rpc/index.ts`.
 */
export const dashboard = dashboardRedis
	? createMicroservice({
			transport: new RedisTransport({ redis: dashboardRedis }),
			namespace: getApplicationIdFromToken(env.BOT_TOKEN),
			service: "dashboard",
			partitions: { count: env.SHARD_COUNT, owned: shardIds },
			onError: error =>
				log.error({ err: error, component: "dashboard" }, "A dashboard call failed.")
		})
	: null;

/**
 * The Redis the Plugin API's calls arrive on, or null when the API isn't configured. It's apart
 * from the dashboard's, so the public service can't make the dashboard's trusted calls.
 */
export const pluginRedis = env.PLUGIN_REDIS_URL
	? new Redis(env.PLUGIN_REDIS_URL, {
			lazyConnect: true,
			enableOfflineQueue: false,
			autoResendUnfulfilledCommands: false,
			maxRetriesPerRequest: 1,
			connectTimeout: 10_000
		}).on("error", error =>
			log.error({ err: error, component: "plugins" }, "Plugin Redis failed.")
		)
	: null;

/**
 * Answers the Plugin API's calls for the guilds on this process's shards, or null when it isn't
 * configured. Handlers are registered by `PluginManager.register`.
 */
export const plugins = pluginRedis
	? createMicroservice({
			transport: new RedisTransport({ redis: pluginRedis }),
			namespace: pluginNamespace(getApplicationIdFromToken(env.BOT_TOKEN)),
			service: PLUGIN_SERVICE,
			partitions: { count: env.SHARD_COUNT, owned: shardIds },
			onError: error =>
				log.error({ err: error, component: "plugins" }, "A plugin call failed.")
		})
	: null;

/**
 * The active application logger. It is initialized during process startup.
 */
export let log: Logger = pino({ enabled: false });

/**
 * The worker-thread transport that owns the console and Axiom destinations.
 */
let transport: ReturnType<typeof pino.transport> | undefined;

/**
 * Sensitive fields removed before a record reaches any transport.
 */
const REDACT_PATHS = [
	"authorization",
	"*.authorization",
	"*.*.authorization",
	"token",
	"*.token",
	"*.*.token",
	"apiKey",
	"*.apiKey",
	"*.*.apiKey",
	"password",
	"*.password",
	"*.*.password"
];

/**
 * Replaces the token in webhook and interaction addresses, such as the URL a failed Discord request
 * carries, so logs and error reports can't be used to post as a server's webhooks.
 *
 * @param text Text that may hold such an address.
 * @returns The text, with each token replaced.
 */
export function hideWebhookTokens(text: string): string {
	return text.replace(/(\/webhooks\/\d{17,20}\/)[\w.-]+/g, "$1[REDACTED]");
}

/**
 * Initializes the process-wide Pino logger with console and Axiom outputs.
 *
 * The console, and Axiom where it is set, run in Pino's worker thread, keeping formatting and
 * network delivery outside the application's main event loop.
 *
 * @param env The validated process environment.
 */
export function initLogger(env: Env): void {
	if (transport) return;

	transport = pino.transport({
		targets: [
			{
				target: "pino-pretty",
				level: "info",
				options: {
					colorize: process.stdout.isTTY,
					translateTime: "SYS:standard",
					ignore: "pid,hostname",
					destination: 1
				}
			},
			// Logs leave the machine only when somewhere to send them is set.
			...(env.AXIOM_API_KEY && env.AXIOM_DATASET
				? [
						{
							target: "@axiomhq/pino",
							level: "info",
							options: {
								dataset: env.AXIOM_DATASET,
								token: env.AXIOM_API_KEY,
								axiomClient: "repaint-pino"
							}
						}
					]
				: [])
		]
	});

	log = pino(
		{
			name: "repaint",
			level: "info",
			base: { service: "repaint" },
			redact: {
				paths: REDACT_PATHS,
				censor: "[REDACTED]"
			},
			hooks: { streamWrite: hideWebhookTokens }
		},
		transport
	);
}

/**
 * Closes the Pino transport and waits for its destinations to flush.
 */
export async function flushLogger(): Promise<void> {
	const activeTransport = transport;
	if (!activeTransport) return;

	transport = undefined;

	await new Promise<void>((resolve, reject) => {
		activeTransport.once("finish", resolve);
		activeTransport.once("error", reject);
		activeTransport.end();
	});
}
