import { randomBytes } from "node:crypto";
import { createCsrfMiddleware, createMiddleware, createStart } from "@tanstack/react-start";

/**
 * Protects the public read-only viewer without storing the URL's fragment key in a session.
 */
const security = createMiddleware().server(async context => {
	if (context.request.url.length > 4_096) {
		return new Response("Request URL too long.", { status: 414 });
	}

	if (!["GET", "HEAD"].includes(context.request.method)) {
		return new Response("Method not allowed.", { status: 405 });
	}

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
			"media-src https:",
			"connect-src 'self'",
			"font-src 'self'",
			"object-src 'none'",
			"frame-src 'none'",
			"frame-ancestors 'none'",
			"base-uri 'none'",
			"form-action 'none'"
		].join("; ")
	);
	headers.set("Cache-Control", "private, no-store");
	headers.set("Referrer-Policy", "no-referrer");
	headers.set("X-Content-Type-Options", "nosniff");
	headers.set("X-Frame-Options", "DENY");
	headers.set("X-Robots-Tag", "noindex, nofollow, noarchive");
	headers.set("Cross-Origin-Opener-Policy", "same-origin");
	headers.set("Cross-Origin-Resource-Policy", "same-origin");
	headers.set("Permissions-Policy", "camera=(), microphone=(), geolocation=(), payment=()");
	return result;
});

/**
 * Restricts server-function RPC requests to the same origin without affecting transcript pages.
 */
const csrfMiddleware = createCsrfMiddleware({
	filter: context => context.handlerType === "serverFn"
});

export const startInstance = createStart(() => ({
	requestMiddleware: [security, csrfMiddleware]
}));
