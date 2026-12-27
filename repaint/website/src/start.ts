import { randomBytes } from "node:crypto";
import { createCsrfMiddleware, createMiddleware, createStart } from "@tanstack/react-start";

import { isTranscriptPath } from "@/lib/Site";

/**
 * Sends visitors of the address transcripts used to have to the same page here. Browsers carry the
 * key after the # over to the new address themselves.
 */
const oldLinksMiddleware = createMiddleware().server(context => {
	const old = process.env.TRANSCRIPTS_OLD_ORIGIN?.trim();
	const url = new URL(context.request.url);

	if (!old || url.host !== new URL(old).host) return context.next();

	const origin = (process.env.WEBSITE_ORIGIN ?? "https://paint.blue").replace(/\/+$/, "");

	return new Response(null, {
		status: 307,
		headers: {
			Location: `${origin}${url.pathname}${url.search}`,
			"Cache-Control": "no-store",
			"Referrer-Policy": "no-referrer"
		}
	});
});

/**
 * Adds the browser security headers. Only the site's own scripts run: the router's carry a nonce
 * made for each request. Transcripts are private, so their pages and data are never cached, indexed
 * or named to other sites.
 */
const securityMiddleware = createMiddleware().server(async context => {
	const isTranscript = isTranscriptPath(context.pathname);

	if (context.request.url.length > 4_096)
		return new Response("Request URL too long.", { status: 414 });
	if (isTranscript && !["GET", "HEAD"].includes(context.request.method))
		return new Response("Method not allowed.", { status: 405 });

	const nonce = randomBytes(16).toString("base64");
	const result = await context.next({ context: { cspNonce: nonce } });
	const headers = result.response.headers;

	headers.set(
		"Content-Security-Policy",
		[
			"default-src 'self'",
			`script-src 'self' 'nonce-${nonce}' 'strict-dynamic'`,
			"style-src 'self' 'unsafe-inline'",
			"img-src 'self' https: data:",
			// Transcripts play videos and audio from Discord and R2.
			...(isTranscript ? ["media-src https:", "frame-src 'none'"] : []),
			"connect-src 'self'",
			"font-src 'self'",
			"object-src 'none'",
			"base-uri 'none'",
			`form-action ${isTranscript ? "'none'" : "'self'"}`,
			"frame-ancestors 'none'"
		].join("; ")
	);
	headers.set("X-Content-Type-Options", "nosniff");
	headers.set("Referrer-Policy", "strict-origin-when-cross-origin");
	headers.set("X-Frame-Options", "DENY");
	headers.set("Cross-Origin-Opener-Policy", "same-origin");

	// The pages fetch their data through server functions.
	if (isTranscript || context.handlerType === "serverFn")
		headers.set("Cache-Control", "private, no-store");

	if (isTranscript) {
		headers.set("Referrer-Policy", "no-referrer");
		headers.set("X-Robots-Tag", "noindex, nofollow, noarchive");
		headers.set("Cross-Origin-Resource-Policy", "same-origin");
		headers.set("Permissions-Policy", "camera=(), microphone=(), geolocation=(), payment=()");
	}

	if (process.env.NODE_ENV === "production")
		headers.set("Strict-Transport-Security", "max-age=31536000");

	return result;
});

/**
 * Accepts server function calls only from the site itself. The erasure form is the first thing
 * that sends anything, and it mustn't be sendable from another site.
 */
const csrfMiddleware = createCsrfMiddleware({
	filter: context => context.handlerType === "serverFn",
	origin: origin =>
		origin === (process.env.WEBSITE_ORIGIN ?? "https://paint.blue").replace(/\/+$/, "") ||
		// Local development runs on a loopback address, whatever the origin is set to.
		(process.env.NODE_ENV !== "production" &&
			/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)),
	failureResponse: new Response("Forbidden", { status: 403 })
});

/** The TanStack Start instance used by the website. */
export const startInstance = createStart(() => ({
	requestMiddleware: [oldLinksMiddleware, securityMiddleware, csrfMiddleware]
}));
