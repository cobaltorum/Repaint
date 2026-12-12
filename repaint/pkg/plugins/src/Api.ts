/**
 * The API's version, which starts every path.
 */
export const PLUGIN_API_VERSION = "v1";

/**
 * The largest request body, in bytes.
 */
export const MAX_BODY_BYTES = 64 * 1_024;

/**
 * Why the Plugin API refused a call.
 *
 * - `unauthorized`: the key is missing, unknown, revoked, or expired.
 * - `not_connected`: the server no longer has the key's app connected.
 * - `rate_limited`: the server or the key reached its requests for this minute.
 * - `invalid`: the request isn't what the call takes.
 * - `conflict`: a manifest declares a kind older than before, or changed without a new version.
 * - `unavailable`: Repaint can't be reached just now.
 */
export type PluginErrorCode =
	| "unauthorized"
	| "not_connected"
	| "rate_limited"
	| "invalid"
	| "conflict"
	| "too_large"
	| "not_found"
	| "method_not_allowed"
	| "unavailable";

/**
 * What every refused call answers with.
 */
export interface PluginErrorBody {
	/** The refusal. */
	readonly error: {
		/** Why. */
		readonly code: PluginErrorCode;

		/** Why, in words. */
		readonly message: string;

		/** What's wrong with a manifest or a request, where more than one thing can be. */
		readonly problems?: readonly string[];

		/** The kind a manifest conflicts over. */
		readonly kind?: string;
	};
}

/**
 * What is left of the minute's requests: the lower of the server's and the key's.
 */
export interface PluginRate {
	/** The minute's requests. */
	readonly limit: number;

	/** How many are left. */
	readonly remaining: number;

	/** Seconds until the minute is over. */
	readonly resetSeconds: number;
}

/**
 * The answer to `GET /v1/me`.
 */
export interface PluginMe {
	/** The server. */
	readonly server: string;

	/** The app. */
	readonly app: string;

	/** The key the call was made with. */
	readonly key: {
		/** Its ID. */
		readonly id: string;

		/** Its name. */
		readonly name: string;

		/** When it stops working, in ISO 8601, where it has been rotated. */
		readonly expiresAt: string | null;
	};

	/** Whether the server has AI Auto Moderation on. Nothing is stored while it's off. */
	readonly detection: boolean;

	/** The kinds the app declares in this server now. */
	readonly kinds: readonly {
		/** The kind. */
		readonly kind: string;

		/** Its version. */
		readonly version: number;

		/** Whether the server turned it on. */
		readonly on: boolean;

		/** Whether this key may send it. */
		readonly allowed: boolean;

		/** How long a signal of the kind counts in this server. Null where the kind is off. */
		readonly expiresAfterMs: number | null;
	}[];
}

/**
 * The answer to `PUT /v1/manifest`.
 */
export interface PluginManifestAccepted {
	/** That it was declared. */
	readonly declared: true;
}
