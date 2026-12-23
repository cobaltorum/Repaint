import { createEnv } from "@t3-oss/env-core";
import { config } from "dotenv";
import { z } from "zod";
import { normalizePostgresSslMode } from "@repaint/database";

// bun-ignore TS100172 only a run on Node reads .env; the executable gets its environment from its runner
config({ path: new URL("../.env", import.meta.url) });

export const env = createEnv({
	/**
	 * These are the environment variables that are available on the server side.
	 *
	 * Since this is a server-side only app, we can safely include sensitive information like API keys and tokens here.
	 */
	server: {
		BOT_TOKEN: z.string().nonempty(),
		/**
		 * Whether preserved guild-level bot errors also reach the application log transports.
		 */
		BOT_ERRORS_LOG_TO_CONSOLE: z
			.enum(["true", "false"])
			.default("false")
			.transform(value => value === "true"),
		/**
		 * The dedicated viewer origin; absent disables transcript generation.
		 */
		TRANSCRIPTS_ORIGIN: z
			.url()
			.refine(value => {
				const url = new URL(value);
				return (
					!url.username &&
					!url.password &&
					!url.search &&
					!url.hash &&
					(url.protocol === "https:" ||
						(url.protocol === "http:" &&
							["localhost", "127.0.0.1"].includes(url.hostname)))
				);
			}, "Use an HTTPS viewer URL, or HTTP on localhost.")
			.optional(),
		DASHBOARD_REDIS_URL: z.url().optional(),
		/**
		 * The port the dashboard's calls arrive on. Keep it off the public internet.
		 */
		DASHBOARD_API_PORT: z.coerce.number().int().min(1).max(65_535).default(3008),
		/**
		 * The secret the dashboard sends with every call. Without it, the bot doesn't answer the
		 * dashboard. It must match the dashboard's BOT_API_TOKEN.
		 */
		DASHBOARD_API_TOKEN: z.string().min(32).max(1_024).optional(),
		/**
		 * The Redis server the gateway relay publishes Discord events to.
		 */
		GATEWAY_REDIS_URL: z.url(),
		/**
		 * The gateway relay's Redis namespace. Must match the relay's value.
		 */
		GATEWAY_NAMESPACE: z
			.string()
			.regex(/^[a-zA-Z0-9:_-]{1,128}$/)
			.default("repaint"),
		/**
		 * The application's total Discord shard count. This worker consumes every shard.
		 */
		SHARD_COUNT: z.coerce.number().int().min(1).default(1),
		/** Where errors are reported. Without it, they aren't sent to Sentry. */
		SENTRY_DSN: z.string().optional(),
		DEVELOPER_IDS: z
			.string()
			.transform(value => value.split(",").map(id => id.trim()))
			.default([]),
		DATABASE_URL: z.string().nonempty().transform(normalizePostgresSslMode),
		/**
		 * Delivers logs to Axiom, together with AXIOM_DATASET. Without both, logs only reach the
		 * console.
		 */
		AXIOM_API_KEY: z.string().nonempty().optional(),
		AXIOM_DATASET: z.string().nonempty().optional(),
		/**
		 * The contents of repaint.config.yml, for hosts that can't mount the file, such as Railway.
		 * When set, the file is ignored.
		 */
		REPAINT_CONFIG: z.string().nonempty().optional(),
		AUTOMOD_SOCKET: z.string().nonempty().optional(),
		AUTOMOD_REQUEST_TIMEOUT_MS: z.coerce.number().int().min(10).default(1_000),
		/**
		 * The message store service's socket. Defaults to /run/repaint/messages.sock, or the
		 * repaint-messages named pipe on Windows.
		 */
		MESSAGES_SOCKET: z.string().nonempty().optional(),
		/**
		 * The media service's socket. Defaults to /run/repaint/media.sock, or the repaint-media
		 * named pipe on Windows.
		 */
		MEDIA_SOCKET: z.string().nonempty().optional(),
		/**
		 * The services' TCP addresses, as host:port, for hosts where the bot can't share a socket
		 * file with them, such as Railway. Each one set wins over its socket and needs SERVICE_TOKEN.
		 */
		AUTOMOD_TCP: z.string().nonempty().optional(),
		MESSAGES_TCP: z.string().nonempty().optional(),
		MEDIA_TCP: z.string().nonempty().optional(),
		/**
		 * The secret every TCP connection to the services opens with. It must match theirs.
		 */
		SERVICE_TOKEN: z.string().min(32).max(1_024).optional(),
		/**
		 * How long most message store requests may take. Lookups can wait up to the service's
		 * MESSAGES_READ_BARRIER_MS for the gateway stream to catch up.
		 */
		MESSAGES_REQUEST_TIMEOUT_MS: z.coerce.number().int().min(10).default(5_000),
		/**
		 * Cloudflare R2 credentials for saved transcript media. Without them, transcripts keep
		 * Discord attachment links.
		 */
		R2_ACCOUNT_ID: z.string().nonempty().optional(),
		R2_ACCESS_KEY_ID: z.string().nonempty().optional(),
		R2_SECRET_ACCESS_KEY: z.string().nonempty().optional(),
		R2_BUCKET: z.string().nonempty().optional(),
		/**
		 * Jev's API key, for AI Auto Moderation. Without it, content isn't checked against custom
		 * signals.
		 */
		JEV_API_KEY: z.string().nonempty().optional(),
		/**
		 * A gateway to reach Jev through, instead of TypeSafe's own address.
		 */
		JEV_BASE_URL: z.url().optional(),
		/**
		 * OpenAI's API key, for its moderation model. Without it, flagged content can't be
		 * screened, so AI Auto Moderation keeps and shows none of it.
		 */
		OPENAI_API_KEY: z.string().nonempty().optional(),
		ACCOUNT_HASH_KEY: z.string().min(32).optional(),
		/**
		 * The Redis the Plugin API's calls arrive on. Without it, the API isn't answered.
		 */
		PLUGIN_REDIS_URL: z.url().optional(),
		/**
		 * 32 bytes in base64 that plugin webhooks' signing secrets are encrypted under. Without it,
		 * no webhook can be set and no notice is sent.
		 */
		PLUGIN_SECRET_KEY: z.string().optional()
	},

	/**
	 * These are the environment variables that are available on the client side.
	 *
	 * Since this is a server-side only app, we don't need to include any client-side environment variables here.
	 */
	client: {},

	/**
	 * This is the prefix that will be used for client-side environment variables. Any environment variable that starts with this prefix will be available on the client side.
	 */
	clientPrefix: "PUBLIC_ENV_",

	/**
	 * This is the runtime environment that will be used to load the environment variables.
	 *
	 * By default, this is set to `process.env`, which is the Node.js environment.
	 */
	runtimeEnv: process.env,

	/**
	 * This option allows you to treat empty strings as undefined values. If set to true, any environment variable that is an empty string will be treated as undefined. This can be useful for optional environment variables that may not be set.
	 */
	emptyStringAsUndefined: true
});

export type Env = typeof env;
