import { createRoute } from "@root/DashboardApi.js";
import { getDeveloperGuilds } from "@lib/DeveloperMode.js";

/**
 * Lists every guild a developer can open, while developer mode is on.
 */
export const GET = createRoute({
	access: "account",
	gathered: true,
	handler: ({ actor }) => getDeveloperGuilds({ actor })
});
