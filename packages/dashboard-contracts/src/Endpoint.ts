import type { z } from "zod";

/**
 * One of the bot's HTTP endpoints for the dashboard: where it lives, and the shapes it takes and
 * returns. The bot validates both, so a buggy handler can't send a malformed response.
 *
 * - The path's `:guildId`, when it has one, picks the worker that owns the guild's shard.
 * - The signed-in user travels in the `x-repaint-user` header and becomes the request's `actor`.
 * - A GET sends the rest of its request as JSON in `?input=`. A POST sends it as the JSON body.
 */
export interface Endpoint<
	// `any` lets every endpoint satisfy a bare `Endpoint`.
	// oxlint-disable-next-line no-explicit-any
	Request extends z.ZodObject = z.ZodObject<any>,
	// oxlint-disable-next-line no-explicit-any
	Response extends z.ZodType = z.ZodType<any>
> {
	/**
	 * GET for reads, POST for changes and for reads whose request is too big for a URL.
	 */
	readonly method: "GET" | "POST";

	/**
	 * The path, such as `/guilds/:guildId/cases`.
	 */
	readonly path: string;

	/**
	 * The request, including `actor` and the path's `guildId`.
	 */
	readonly request: Request;

	/**
	 * The response.
	 */
	readonly response: Response;
}

/**
 * The request an endpoint takes, before parsing.
 */
export type RequestInput<E extends Endpoint> = z.input<E["request"]>;

/**
 * The request an endpoint's handler receives, after parsing.
 */
export type RequestOutput<E extends Endpoint> = z.output<E["request"]>;

/**
 * The response an endpoint's handler returns, before parsing.
 */
export type ResponseInput<E extends Endpoint> = z.input<E["response"]>;

/**
 * The response the dashboard receives, after parsing.
 */
export type ResponseOutput<E extends Endpoint> = z.output<E["response"]>;

/**
 * The header the signed-in user's ID travels in.
 */
export const USER_HEADER = "x-repaint-user";

/**
 * The header with the time, in milliseconds since 1970, after which the dashboard stops waiting.
 */
export const DEADLINE_HEADER = "x-repaint-deadline";

/**
 * Defines an endpoint.
 *
 * @param endpoint The endpoint.
 * @returns The same endpoint, frozen.
 */
export function defineEndpoint<Request extends z.ZodObject, Response extends z.ZodType>(
	endpoint: Endpoint<Request, Response>
): Endpoint<Request, Response> {
	return Object.freeze(endpoint);
}

/**
 * The body of a failed call.
 */
export interface EndpointFailure {
	/**
	 * A stable reason, such as `BAD_REQUEST`, `REJECTED` or `INTERNAL`.
	 */
	code: string;

	/**
	 * An explanation that's safe to show people.
	 */
	message: string;
}
