/**
 * The application flags that allow the presence intent, limited or not.
 */
const PRESENCE_FLAGS = (1 << 12) | (1 << 13);

/**
 * Where Discord describes the application.
 */
const APPLICATION_URL = "https://discord.com/api/v10/applications/@me";

/**
 * How many times Discord is asked.
 */
const ATTEMPTS = 3;

/**
 * How long one ask may take, in milliseconds.
 */
const TIMEOUT_MS = 10_000;

/**
 * Whether the application may ask for presences.
 */
export type PresenceIntent = "granted" | "missing" | "unknown";

/**
 * Asks Discord whether the application has the presence intent, so the relay doesn't ask for it
 * without, which would close every shard.
 *
 * @param token The bot's token.
 * @param dependencies How Discord is asked and how to wait, for tests.
 * @returns Whether it has the intent, or unknown where Discord couldn't say.
 */
export async function checkPresenceIntent(
	token: string,
	dependencies: {
		readonly fetch?: (url: string, init: RequestInit) => Promise<Response>;
		readonly wait?: (ms: number) => Promise<unknown>;
	} = {}
): Promise<PresenceIntent> {
	const send = dependencies.fetch ?? fetch;
	const wait =
		dependencies.wait ?? ((ms: number) => new Promise(resolve => setTimeout(resolve, ms)));

	for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
		try {
			const response = await send(APPLICATION_URL, {
				headers: { Authorization: `Bot ${token}` },
				signal: AbortSignal.timeout(TIMEOUT_MS)
			});

			if (response.ok) {
				const body: unknown = await response.json();
				const flags =
					typeof body === "object" && body !== null
						? Reflect.get(body, "flags")
						: undefined;

				if (typeof flags !== "number") return "unknown";

				return flags & PRESENCE_FLAGS ? "granted" : "missing";
			}
		} catch {
			// Asked again below.
		}

		if (attempt < ATTEMPTS) await wait(attempt * 1_000);
	}

	return "unknown";
}
