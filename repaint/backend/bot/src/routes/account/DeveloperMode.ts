import { z } from "zod";
import { createRoute } from "@root/DashboardApi.js";
import { setDeveloperMode } from "@lib/DeveloperMode.js";

/**
 * Reads whether the signed-in user may use developer mode and has it on, or turns it on or off.
 */
export const POST = createRoute({
	access: "account",
	input: z.object({ isOn: z.boolean().optional() }),
	handler: ({ actor, input }) => setDeveloperMode({ actor, ...input })
});
