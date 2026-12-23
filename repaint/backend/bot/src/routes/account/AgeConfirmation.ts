import { createRoute } from "@root/DashboardApi.js";
import { getAgeConfirmation, withdrawAge } from "@lib/detection/managers/Dashboard.js";

/**
 * Reads the viewer's own age confirmation. It takes no server, so it can be read anywhere.
 */
export const GET = createRoute({
	access: "account",
	handler: ({ actor }) => getAgeConfirmation(actor)
});

/**
 * Withdraws the viewer's own age confirmation.
 */
export const DELETE = createRoute({
	access: "account",
	handler: ({ actor }) => withdrawAge(actor)
});
