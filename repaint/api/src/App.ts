import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { isIP } from "node:net";
import {
	MAX_BODY_BYTES,
	PLUGIN_API_VERSION,
	PluginBatchSchema,
	batchProblems,
	parsePluginKey,
	rpcRequestPluginCases,
	rpcRequestPluginHeartbeat,
	rpcRequestPluginManifest,
	rpcRequestPluginMe,
	rpcRequestPluginSignals,
	type PluginCallRequest,
	type PluginErrorBody,
	type PluginErrorCode,
	type PluginRate,
	type PluginReply
} from "@repaint/plugins";
import type { Contract, RequestInput, ResponseOutput } from "@repaint/rpc";

/**
 * The most addresses counted in a minute. Past it, a new address goes uncounted rather than
 * letting the map grow.
 */
const MAX_ADDRESSES = 50_000;

/**
 * A minute, in milliseconds.
 */
const MINUTE_MS = 60_000;

/**
 * Each refusal's HTTP status.
 */
const STATUSES: Record<PluginErrorCode, number> = {
	unauthorized: 401,
	not_connected: 403,
	rate_limited: 429,
	invalid: 400,
	conflict: 409,
	too_large: 413,
	not_found: 404,
	method_not_allowed: 405,
	unavailable: 503
};

/**
 * Each refusal, in words.
 */
const MESSAGES: Record<PluginErrorCode, string> = {
	unauthorized: "The key isn't valid.",
	not_connected: "The server no longer has this key's app connected.",
	rate_limited: "Too many requests this minute.",
	invalid: "The request isn't what this call takes.",
	conflict: "The manifest conflicts with what was declared before.",
	too_large: "The request body is too large.",
	not_found: "There's no such call.",
	method_not_allowed: "This call doesn't take that method.",
	unavailable: "Repaint can't answer just now. Try again."
};

/**
 * The method each fixed path takes.
 */
const METHODS: Readonly<Record<string, string>> = {
	[`/${PLUGIN_API_VERSION}/me`]: "GET",
	[`/${PLUGIN_API_VERSION}/manifest`]: "PUT",
	[`/${PLUGIN_API_VERSION}/signals`]: "POST",
	[`/${PLUGIN_API_VERSION}/heartbeat`]: "POST"
};

/**
 * What the API works with.
 */
export interface AppDependencies {
	/** Asks the bot. */
	send<Call extends Contract>(
		contract: Call,
		request: RequestInput<Call>
	): Promise<ResponseOutput<Call>>;

	/** The current time, in milliseconds. */
	now(): number;

	/** How many proxies in front are believed about a caller's address. */
	readonly trustedProxies: number;

	/** A header the proxy in front always sets to the caller's address, in lowercase. */
	readonly addressHeader?: string | undefined;

	/** The most requests one address makes in a minute. */
	readonly addressLimit: number;

	/** Reports an error. */
	onError(error: unknown): void;
}

/**
 * What a call is answered with.
 */
interface Answer {
	/** The HTTP status. */
	readonly status: number;

	/** The JSON body. */
	readonly body: object;

	/** Headers besides the usual. */
	readonly headers?: Record<string, string>;
}

/**
 * Builds a refusal.
 *
 * @param code Why.
 * @param extra What else the error says.
 * @param headers Headers besides the usual.
 * @returns The answer.
 */
function refuse(
	code: PluginErrorCode,
	extra: Partial<PluginErrorBody["error"]> = {},
	headers?: Record<string, string>
): Answer {
	const body: PluginErrorBody = { error: { code, message: MESSAGES[code], ...extra } };

	return { status: STATUSES[code], body, ...(headers ? { headers } : {}) };
}

/**
 * Writes what's left of the minute's requests as headers.
 *
 * @param rate The rate.
 * @returns The headers.
 */
function rateHeaders(rate: PluginRate): Record<string, string> {
	return {
		"RateLimit-Limit": String(rate.limit),
		"RateLimit-Remaining": String(rate.remaining),
		"RateLimit-Reset": String(rate.resetSeconds)
	};
}

/**
 * Finds the caller's address: the one the trusted proxies say, or the connection's.
 *
 * @param forwarded The X-Forwarded-For header, or the one set to be read instead.
 * @param connection The connection's address.
 * @param trustedProxies How many proxies stand in front.
 * @returns The address, or null where there's none.
 */
export function callerAddress(
	forwarded: string | undefined,
	connection: string | undefined,
	trustedProxies: number
): string | null {
	const entries = forwarded?.split(",").map(entry => entry.trim()) ?? [];
	const claimed =
		trustedProxies > 0 && entries.length >= trustedProxies
			? entries[entries.length - trustedProxies]
			: undefined;
	const address = claimed && isIP(claimed) ? claimed : connection;

	return address && isIP(address) ? address : null;
}

/**
 * Counts each address's requests in the current minute.
 */
class AddressCounts {
	/**
	 * The minute being counted.
	 */
	private _minute = 0;

	/**
	 * Each address's requests this minute.
	 */
	private readonly _counts = new Map<string, number>();

	/**
	 * The most requests an address makes in a minute.
	 */
	private readonly _limit: number;

	/**
	 * @param limit The most requests an address makes in a minute.
	 */
	public constructor(limit: number) {
		this._limit = limit;
	}

	/**
	 * Counts a request.
	 *
	 * @param address The caller's address.
	 * @param now The time, in milliseconds.
	 * @returns Whether it's within the limit.
	 */
	public allows(address: string, now: number): boolean {
		const minute = Math.floor(now / MINUTE_MS);

		if (minute !== this._minute) {
			this._minute = minute;
			this._counts.clear();
		}

		const count = (this._counts.get(address) ?? 0) + 1;

		if (count === 1 && this._counts.size >= MAX_ADDRESSES) return true;

		this._counts.set(address, count);

		return count <= this._limit;
	}
}

/**
 * Reads a request's body, up to the largest allowed.
 *
 * @param request The request.
 * @returns The body, or null for one too large.
 */
function readBody(request: IncomingMessage): Promise<Buffer | null> {
	if (Number(request.headers["content-length"] ?? 0) > MAX_BODY_BYTES)
		return Promise.resolve(null);

	return new Promise((resolve, reject) => {
		const chunks: Buffer[] = [];
		let bytes = 0;

		request.on("data", (chunk: Buffer) => {
			bytes += chunk.length;

			if (bytes <= MAX_BODY_BYTES) chunks.push(chunk);
			else resolve(null);
		});
		request.on("end", () => resolve(Buffer.concat(chunks)));
		request.on("error", reject);
	});
}

/**
 * Builds the Plugin API. It holds no database and never talks to Discord: it checks a request's
 * shape and size, limits floods from one address, and asks the bot, which checks the key on every
 * call and does everything else.
 *
 * @param dependencies What the API works with.
 * @returns The API.
 */
export function createApp(dependencies: AppDependencies): { server(): Server } {
	const counts = new AddressCounts(dependencies.addressLimit);

	/**
	 * Asks the bot, and answers with what it says.
	 *
	 * @param call The call to the bot.
	 * @param answer Answers with the bot's body.
	 * @returns The answer.
	 */
	async function ask<Body>(
		call: () => Promise<PluginReply<Body>>,
		answer: (body: Body) => Answer
	): Promise<Answer> {
		let reply: PluginReply<Body>;

		try {
			reply = await call();
		} catch (error) {
			dependencies.onError(error);

			return refuse("unavailable");
		}

		const rate = reply.rate ? rateHeaders(reply.rate) : undefined;

		if (reply.status === "refused")
			return refuse(
				reply.reason,
				{},
				reply.reason === "rate_limited" && reply.rate
					? { ...rate, "Retry-After": String(reply.rate.resetSeconds) }
					: rate
			);

		const answered = answer(reply.body);

		return { ...answered, headers: { ...rate, ...answered.headers } };
	}

	/**
	 * Answers a request.
	 *
	 * @param request The request.
	 * @returns The answer.
	 */
	async function route(request: IncomingMessage): Promise<Answer> {
		const url = new URL(request.url ?? "/", "http://api");
		const path = url.pathname;
		const method = request.method ?? "GET";

		if (path === "/health") return { status: 200, body: { ok: true } };

		const { addressHeader, trustedProxies } = dependencies;
		const forwarded = request.headers[addressHeader ?? "x-forwarded-for"];
		const address = callerAddress(
			Array.isArray(forwarded) ? forwarded.join(",") : forwarded,
			request.socket.remoteAddress,
			// The header holds the caller's address alone, whatever stands in front.
			addressHeader ? 1 : trustedProxies
		);

		if (address && !counts.allows(address, dependencies.now()))
			return refuse("rate_limited", {}, { "Retry-After": "60" });

		const casePath = new RegExp(`^/${PLUGIN_API_VERSION}/cases/(\\d{1,10})$`).exec(path)?.[1];
		const caseNumber = Number(casePath);
		// A case ID is a Postgres integer, counted from 1 in each server.
		const caseId =
			casePath === undefined
				? undefined
				: caseNumber >= 1 && caseNumber <= 2_147_483_647
					? caseNumber
					: null;
		const isCases = path === `/${PLUGIN_API_VERSION}/cases` || caseId !== undefined;
		const expected = isCases
			? "GET"
			: Object.hasOwn(METHODS, path)
				? METHODS[path]
				: undefined;

		if (!expected) return refuse("not_found");
		if (method !== expected) return refuse("method_not_allowed", {}, { Allow: expected });

		const key = /^Bearer (\S+)$/.exec(request.headers.authorization ?? "")?.[1] ?? "";
		const parts = parsePluginKey(key);

		// Nothing reads as a key, so the bot isn't asked.
		if (!parts) return refuse("unauthorized");

		const call: PluginCallRequest = { guildId: parts.guildId, key, ip: address };

		if (isCases) {
			const after = url.searchParams.get("after");

			if (caseId === null) return refuse("not_found");
			if (after !== null && !/^\d{1,13}\.\d{1,10}$/.test(after))
				return refuse("invalid", {
					problems: ["Pass after as a previous answer's next."]
				});

			return ask(
				() =>
					dependencies.send(rpcRequestPluginCases, {
						...call,
						after,
						caseId: caseId ?? null
					}),
				body => ("missing" in body ? refuse("not_found") : { status: 200, body })
			);
		}

		if (path === `/${PLUGIN_API_VERSION}/me`)
			return ask(
				() => dependencies.send(rpcRequestPluginMe, call),
				body => ({ status: 200, body })
			);

		if (path === `/${PLUGIN_API_VERSION}/heartbeat`)
			return ask(
				() => dependencies.send(rpcRequestPluginHeartbeat, call),
				body => ({ status: 200, body })
			);

		const bytes = await readBody(request);

		if (!bytes) return refuse("too_large");

		let sent: unknown;

		try {
			if (!/^application\/json\b/i.test(request.headers["content-type"] ?? ""))
				throw new Error("Not JSON.");

			sent = JSON.parse(bytes.toString("utf8"));
		} catch {
			return refuse("invalid", { problems: ["Send the body as JSON."] });
		}

		if (path === `/${PLUGIN_API_VERSION}/signals`) {
			const batch = PluginBatchSchema.safeParse(sent);

			if (!batch.success)
				return refuse("invalid", { problems: batchProblems(batch.error) });

			return ask(
				() => dependencies.send(rpcRequestPluginSignals, { ...call, batch: sent }),
				outcome =>
					"problems" in outcome
						? refuse("invalid", { problems: outcome.problems })
						: { status: 200, body: outcome }
			);
		}

		return ask(
			() => dependencies.send(rpcRequestPluginManifest, { ...call, manifest: sent }),
			outcome => {
				if (outcome.declared) return { status: 200, body: outcome };
				if ("problems" in outcome)
					return refuse("invalid", { problems: outcome.problems });

				return refuse("conflict", {
					kind: outcome.kind,
					problems: [
						outcome.why === "older"
							? "A newer version of this kind was declared."
							: "A changed kind needs a higher version."
					]
				});
			}
		);
	}

	/**
	 * Sends an answer.
	 *
	 * @param request The request.
	 * @param response The response.
	 * @param answer The answer.
	 */
	function respond(request: IncomingMessage, response: ServerResponse, answer: Answer): void {
		const body = JSON.stringify(answer.body);

		// What's left of a body that wasn't read ends the connection.
		if (answer.status === 413) response.shouldKeepAlive = false;

		response.writeHead(answer.status, {
			"Content-Type": "application/json; charset=utf-8",
			"Content-Length": String(Buffer.byteLength(body)),
			"Cache-Control": "no-store",
			"X-Content-Type-Options": "nosniff",
			// Browsers ignore it over plain http, so local runs are unaffected.
			"Strict-Transport-Security": "max-age=31536000",
			...answer.headers
		});
		response.end(body);
		request.resume();
	}

	return {
		server(): Server {
			const server = createServer((request, response) => {
				void route(request).then(
					answer => respond(request, response, answer),
					(error: unknown) => {
						dependencies.onError(error);
						respond(request, response, refuse("unavailable"));
					}
				);
			});

			server.requestTimeout = 15_000;
			server.headersTimeout = 10_000;
			server.maxHeadersCount = 50;

			return server;
		}
	};
}
