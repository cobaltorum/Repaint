import { createEnv } from "@t3-oss/env-core";
import { config } from "dotenv";
import { z } from "zod";

// bun-ignore TS100172 only a run on Node reads .env; the executable gets its environment from its runner
config({ path: new URL("../.env", import.meta.url) });

export const env = createEnv({
	server: {
		/**
		 * The Discord bot token. Only this process opens gateway connections.
		 */
		BOT_TOKEN: z.string().nonempty(),

		/**
		 * The Redis server shared with bot workers.
		 */
		GATEWAY_REDIS_URL: z.url(),

		/**
		 * The Redis key and channel namespace. Bot workers must use the same value.
		 */
		GATEWAY_NAMESPACE: z
			.string()
			.regex(/^[a-zA-Z0-9:_-]{1,128}$/)
			.default("repaint"),

		/**
		 * The application's total Discord shard count. This relay owns every shard.
		 */
		SHARD_COUNT: z.coerce.number().int().min(1).default(1),

		/**
		 * Whether to ask Discord for presences, so that servers can have members' custom
		 * statuses read. It needs the privileged presence intent, and the instance's
		 * `detection.statuses` switched on too.
		 */
		GATEWAY_STATUSES: z
			.enum(["true", "false"])
			.default("false")
			.transform(value => value === "true")
	},

	runtimeEnv: process.env,

	/**
	 * Treats empty values as absent so optional settings fall back to their defaults.
	 */
	emptyStringAsUndefined: true
});

export type Env = typeof env;
