import { createEnv } from "@t3-oss/env-core";
import { config } from "dotenv";
import { z } from "zod";

config({ path: new URL("../.env", import.meta.url) });

/**
 * The Plugin API's environment.
 */
export const env = createEnv({
	server: {
		/** The Discord application's ID, which names the calls to the bot. */
		DISCORD_CLIENT_ID: z.string().regex(/^\d{17,20}$/),

		/** The Redis the bot answers plugin calls on. */
		PLUGIN_REDIS_URL: z.url(),

		/** The port to listen on. */
		API_PORT: z.coerce.number().int().min(0).max(65_535).default(3004),

		/** How many proxies in front are believed about a caller's address. */
		API_TRUSTED_PROXIES: z.coerce.number().int().min(0).max(5).default(1),

		/** A header the proxy in front always sets to the caller's address, read before the proxies'. */
		API_ADDRESS_HEADER: z.string().toLowerCase().optional(),

		/** The most requests one address makes in a minute, for each copy of the API. */
		API_ADDRESS_LIMIT: z.coerce.number().int().min(1).default(1_200)
	},

	runtimeEnv: process.env,

	emptyStringAsUndefined: true
});
