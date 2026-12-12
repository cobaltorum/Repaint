import { createCsrfMiddleware, createMiddleware, createStart } from "@tanstack/react-start";

/**
 * Adds the browser security headers that can't break the public pages.
 */
const securityMiddleware = createMiddleware().server(async context => {
	const result = await context.next();
	const headers = result.response.headers;

	headers.set("X-Content-Type-Options", "nosniff");
	headers.set("Referrer-Policy", "strict-origin-when-cross-origin");
	headers.set("X-Frame-Options", "DENY");
	headers.set("Cross-Origin-Opener-Policy", "same-origin");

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
