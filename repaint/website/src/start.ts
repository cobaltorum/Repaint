import { randomBytes } from "node:crypto";
import { createCsrfMiddleware, createMiddleware, createStart } from "@tanstack/react-start";

/**
 * The hash of the one script written into the page by hand, in the root route.
 */
const MARK_SCRIPTS_HASH = "'sha256-7VVFi5EEciLDo9h7j774rwxoJCAzWfKQhOfqYtLtWJs='";

/**
 * Adds the browser security headers. Only the site's own scripts run: the router's carry a nonce
 * made for each request.
 */
const securityMiddleware = createMiddleware().server(async context => {
	const nonce = randomBytes(16).toString("base64");
	const result = await context.next({ context: { cspNonce: nonce } });
	const headers = result.response.headers;

	headers.set(
		"Content-Security-Policy",
		[
			"default-src 'self'",
			`script-src 'self' 'nonce-${nonce}' ${MARK_SCRIPTS_HASH} 'strict-dynamic'`,
			"style-src 'self' 'unsafe-inline'",
			"img-src 'self' https: data:",
			"connect-src 'self'",
			"font-src 'self'",
			"object-src 'none'",
			"base-uri 'none'",
			"form-action 'self'",
			"frame-ancestors 'none'"
		].join("; ")
	);
	headers.set("X-Content-Type-Options", "nosniff");
	headers.set("Referrer-Policy", "strict-origin-when-cross-origin");
	headers.set("X-Frame-Options", "DENY");
	headers.set("Cross-Origin-Opener-Policy", "same-origin");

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
		origin === (process.env.WEBSITE_ORIGIN ?? "https://repaint.mt").replace(/\/+$/, "") ||
		// Local development runs on a loopback address, whatever the origin is set to.
		(process.env.NODE_ENV !== "production" &&
			/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)),
	failureResponse: new Response("Forbidden", { status: 403 })
});

/** The TanStack Start instance used by the website. */
export const startInstance = createStart(() => ({
	requestMiddleware: [securityMiddleware, csrfMiddleware]
}));
