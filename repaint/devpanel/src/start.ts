import { randomBytes } from "node:crypto";

import {
	createCsrfMiddleware,
	createMiddleware,
	createServerOnlyFn,
	createStart
} from "@tanstack/react-start";

import { getPanelEnvironment } from "./server/Environment";
import { exceedsBodyLimit } from "./server/Request";

const MaximumRequestLength = 256 * 1_024;

/**
 * Adds request bounds and browser security policy to every dev panel response.
 */
const securityMiddleware = createMiddleware().server(async context => {
	const contentLength = Number(context.request.headers.get("content-length"));

	if (
		(Number.isFinite(contentLength) && contentLength > MaximumRequestLength) ||
		(await exceedsBodyLimit(context.request, MaximumRequestLength))
	) {
		return new Response("Request body too large.", { status: 413 });
	}

	const nonce = randomBytes(16).toString("base64");
	const result = await context.next({ context: { cspNonce: nonce } });
	const headers = result.response.headers;

	setSecurityHeaders(headers, nonce);

	if (!isStaticAsset(context.pathname)) {
		headers.set("Cache-Control", "private, no-store, max-age=0");
		headers.set("Pragma", "no-cache");
	}

	return result;
});

/** The panel's origin, read only on the server so the client bundle leaves out the environment. */
const panelOrigin = createServerOnlyFn(() => getPanelEnvironment().origin);

/**
 * Validates browser metadata for every exposed server function.
 */
const csrfMiddleware = createCsrfMiddleware({
	filter: context => context.handlerType === "serverFn",
	origin: origin => origin === panelOrigin(),
	failureResponse: new Response("Forbidden", { status: 403 })
});

/** The TanStack Start instance used by the dev panel. */
export const startInstance = createStart(() => ({
	requestMiddleware: [securityMiddleware, csrfMiddleware]
}));

/**
 * Applies the dev panel's browser security policy. Images load only from itself and Discord's CDN.
 *
 * @param headers The outgoing response headers.
 * @param nonce The per-request script nonce.
 */
function setSecurityHeaders(headers: Headers, nonce: string): void {
	const environment = getPanelEnvironment();
	const policy = [
		"default-src 'self'",
		`script-src 'self' 'nonce-${nonce}' 'strict-dynamic'`,
		"style-src 'self' 'unsafe-inline'",
		"img-src 'self' https://cdn.discordapp.com data:",
		"connect-src 'self'",
		"font-src 'self'",
		"object-src 'none'",
		"media-src 'none'",
		"base-uri 'none'",
		"form-action 'self'",
		"frame-ancestors 'none'"
	].join("; ");

	headers.set("Content-Security-Policy", policy);
	headers.set("Cross-Origin-Opener-Policy", "same-origin");
	headers.set("Cross-Origin-Resource-Policy", "same-origin");
	headers.set("Origin-Agent-Cluster", "?1");
	headers.set(
		"Permissions-Policy",
		"camera=(), display-capture=(), geolocation=(), microphone=(), payment=(), usb=()"
	);
	headers.set("Referrer-Policy", "no-referrer");
	headers.set("X-Content-Type-Options", "nosniff");
	headers.set("X-Frame-Options", "DENY");
	headers.set("X-Robots-Tag", "noindex, nofollow, noarchive");

	if (!environment.isLocal) headers.set("Strict-Transport-Security", "max-age=31536000");
}

/**
 * Checks whether a request targets an immutable generated asset.
 *
 * @param pathname The current request pathname.
 * @returns Whether the path belongs to a generated asset directory.
 */
function isStaticAsset(pathname: string): boolean {
	return pathname.startsWith("/_build/") || pathname.startsWith("/assets/");
}
