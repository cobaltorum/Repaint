import { setTimeout } from "node:timers/promises";
import { sql } from "kysely";
import { captureError, initSentry } from "@lib/Utils.js";
import { initLogger, log } from "@root/Runtime.js";
import { env } from "./Env.js";
import { registerProcessHandlers, shutdown } from "./Lifecycle.js";
import { automod, client, dashboard, plugins, postgresConnection, database, r2 } from "./Runtime.js";
import { registerRpcHandlers } from "./Rpc.js";
import { ConfigManager } from "@config/ConfigManager.js";
import { MessageManager } from "@lib/Messages.js";
import { MigrationLock } from "@lib/MigrationLock.js";
import { PluginManager } from "@lib/plugins/Plugins.js";
import { CommandManager } from "@handlers/CommandManager.js";
import { ComponentManager } from "@handlers/Components.js";
import { EventListenerManager } from "@handlers/Events.js";
import { GuildCommandManager } from "@handlers/Registration.js";

/**
 * How many times startup tries to synchronize with the gateway relay.
 */
const MAX_GATEWAY_LOGIN_ATTEMPTS = 10;

/**
 * The delay between gateway login attempts, in milliseconds.
 */
const GATEWAY_LOGIN_RETRY_DELAY_MS = 3_000;

/**
 * The shortest wait for a Discord rate limit that is logged, in milliseconds.
 */
const LOGGED_RATE_LIMIT_MS = 10_000;

async function main(): Promise<void> {
	initSentry(env);
	initLogger(env);
	registerProcessHandlers();

	// Attempt to connect to the automod service.
	await automod.connect();

	// Load global config.
	await ConfigManager.loadGlobalConfig();

	// Cache commands.
	await CommandManager.load();

	// Cache components.
	await ComponentManager.load();

	// Mount event listeners.
	await EventListenerManager.mount();

	// Attempt to connect to the database.
	// We run a simple test query to ensure the connection is valid.
	await sql`select 1`.execute(database).then(() => log.info("Database connection established."));

	// Before any event arrives, so nothing runs in a locked server.
	await MigrationLock.load();

	// Connect to the message store service.
	await MessageManager.open().then(() => log.info("Message store connected."));

	// Buffered attachments nobody saved are deleted a day after upload by the bucket itself.
	void r2?.expireBufferedMedia().catch((error: unknown) => {
		log.warn({ err: error }, "Could not set the buffered media lifecycle rule.");
	});

	// Listen for guild config updates and invalidate the cache when they occur.
	await postgresConnection.listen("config_updated", async guildId => {
		if (!/^\d{17,20}$/.test(guildId)) return;

		ConfigManager.invalidateGuildConfig(guildId);
		if (!client.applicationId) return;

		try {
			await ConfigManager.getGuildConfig(guildId, true);
		} catch (error) {
			captureError(error, "Failed to reload an updated guild configuration.", {
				component: "config",
				guildId
			});
		}
	});

	// Listen for user config updates and invalidate the cache when they occur.
	await postgresConnection.listen("user_config_updated", userId => {
		if (!/^\d{17,20}$/.test(userId)) return;
		return ConfigManager.invalidateUserConfig(userId);
	});

	// Ready starts answering dashboard calls, once the guilds are cached.
	if (dashboard) registerRpcHandlers(dashboard);
	if (plugins) PluginManager.register(plugins);

	// Discord's rate limits are waited out, which would otherwise look like the bot hanging. The
	// client's own event isn't used, because it leaves out the limits Discord answers with.
	client.rest.options.rejectOnRateLimit = data => {
		const { method, route, global, retryAfter } = data;

		if (retryAfter >= LOGGED_RATE_LIMIT_MS)
			log.warn(
				{ component: "rest", method, route, global, retryAfter },
				"Discord rate limited a request."
			);

		return GuildCommandManager.isRegistration(data);
	};

	// Synchronize with the gateway relay, which may still be starting.
	await connectGateway();
}

/**
 * Logs in through the gateway relay, retrying while the relay finishes its own startup.
 *
 * A worker's first login rejects until the relay has identified every shard, which takes a few
 * seconds when both processes start together. Later disconnects recover inside the transport.
 */
async function connectGateway(): Promise<void> {
	for (let attempt = 1; ; attempt++) {
		try {
			await client.login(env.BOT_TOKEN);
			return;
		} catch (error) {
			if (attempt >= MAX_GATEWAY_LOGIN_ATTEMPTS) throw error;

			log.warn(
				{ component: "gateway", attempt, err: error },
				"The gateway relay is not ready yet; retrying."
			);
			await setTimeout(GATEWAY_LOGIN_RETRY_DELAY_MS);
		}
	}
}

void main().catch(error => {
	captureError(error, "Repaint failed to start.");
	void shutdown(1);
});
