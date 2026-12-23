import { z } from "zod";
import { createRoute } from "@root/DashboardApi.js";
import { getErrorLog, deleteErrors } from "@lib/BotErrors.js";

/**
 * Reads a page of the bot's errors in the server.
 */
export const GET = createRoute({
	access: "settings",
	input: z.object({
		cursor: z
			.string()
			.max(256)
			.regex(/^[a-zA-Z0-9_-]+$/)
			.optional()
	}),
	handler: ({ context, input }) => getErrorLog(context, input)
});

/**
 * Deletes some of the bot's errors, or all of them.
 */
export const DELETE = createRoute({
	access: "settings",
	fresh: true,
	input: z.object({
		ids: z
			.array(z.string().regex(/^[a-f0-9]{32}$/))
			.min(1)
			.max(100)
			.nullable()
	}),
	handler: ({ context, input }) => deleteErrors(context, input)
});
