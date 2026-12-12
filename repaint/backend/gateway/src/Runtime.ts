import { GatewayIntentBits } from "@discordjs/core";
import { Redis } from "ioredis";
import { GatewayRelay, RedisStream } from "@repaint/discord-core/redis";

import { env } from "./Env.js";
import StatusFilter from "./statuses/StatusFilter.js";
import StatusLists from "./statuses/StatusLists.js";

import pino from "pino";

/**
 * Every intent Repaint's bot workers depend on. Workers receive exactly what the relay identifies with.
 */
const GATEWAY_INTENTS = [
	GatewayIntentBits.Guilds,
	GatewayIntentBits.GuildMembers,
	GatewayIntentBits.GuildMessages,
	GatewayIntentBits.GuildWebhooks,
	GatewayIntentBits.MessageContent,
	GatewayIntentBits.GuildModeration,
	GatewayIntentBits.AutoModerationExecution,
	GatewayIntentBits.GuildVoiceStates,
	GatewayIntentBits.GuildMessageReactions
];

/**
 * Sensitive fields removed before a record reaches the console.
 */
const REDACT_PATHS = ["token", "*.token", "*.*.token", "authorization", "*.authorization"];

/**
 * The base Redis connection. The relay and its transport only open duplicates of it,
 * so it stays lazy and never connects itself.
 */
export const redis = new Redis(env.GATEWAY_REDIS_URL, { lazyConnect: true });

/**
 * What reads members' custom statuses: its own connection, the list of servers that read them,
 * and what of each presence is passed on.
 */
export function createStatuses() {
	const connection = redis.duplicate({ lazyConnect: false, maxRetriesPerRequest: 1 });
	const onError = (error: unknown) =>
		log.warn({ err: error }, "Reading custom statuses ran into a problem.");
	connection.on("error", onError);

	const filter: StatusFilter = new StatusFilter({
		isListed: guildId => lists.isListed(guildId),
		now: Date.now,
		onError
	});
	const lists = new StatusLists({
		redis: connection,
		namespace: env.GATEWAY_NAMESPACE,
		takeDropped: () => filter.takeDropped(),
		countDropped: counts => filter.countDropped(counts),
		now: Date.now,
		onError
	});

	return { connection, filter, lists };
}

/**
 * Creates the relay owning every Discord shard and publishing their events to bot workers.
 *
 * @param statuses What reads custom statuses, with which the relay asks for presences, or null
 * so that nothing of it runs.
 */
export function createRelay(statuses: ReturnType<typeof createStatuses> | null): GatewayRelay {
	return new GatewayRelay({
		transport: new RedisStream({ redis, namespace: env.GATEWAY_NAMESPACE }),
		intents: statuses
			? [...GATEWAY_INTENTS, GatewayIntentBits.GuildPresences]
			: GATEWAY_INTENTS,
		...(statuses ? { filter: statuses.filter.filter } : {}),
		shardIds: Array.from({ length: env.SHARD_COUNT }, (_, shardId) => shardId),
		shardCount: env.SHARD_COUNT
	});
}

/**
 * The worker-thread transport that owns the console destination.
 */
const transport = pino.transport({
	target: "pino-pretty",
	options: {
		colorize: process.stdout.isTTY,
		translateTime: "SYS:standard",
		ignore: "pid,hostname",
		destination: 1
	}
});

/**
 * The process-wide logger.
 */
export const log = pino(
	{
		name: "repaint-gateway",
		level: "info",
		base: { service: "repaint-gateway" },
		redact: { paths: REDACT_PATHS, censor: "[REDACTED]" }
	},
	transport
);

/**
 * Closes the logger transport and waits for buffered records to reach the console.
 */
export async function flushLogger(): Promise<void> {
	await new Promise<void>((resolve, reject) => {
		transport.once("finish", resolve);
		transport.once("error", reject);
		transport.end();
	});
}
