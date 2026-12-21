import { Snowflake } from "@discordjs/core";
import {
	developerModeKey,
	rpcRequestDeveloperGuilds,
	rpcRequestDeveloperMode
} from "@repaint/dashboard-contracts";
import { RequestOutput, ResponseInput } from "@repaint/rpc";
import { DashboardError } from "@lib/Dashboard.js";
import { env } from "@root/Env.js";
import { client, dashboardRedis, log } from "@root/Runtime.js";

/**
 * How long the mode stays on, in milliseconds, so nobody leaves it on for good.
 */
const MODE_LIFETIME_MS = 4 * 60 * 60_000;

/**
 * Checks whether a dashboard user is one of Repaint's developers with developer mode on.
 *
 * @param userId The user.
 * @returns Whether server access checks are skipped for them.
 */
export async function isDeveloperModeOn(userId: Snowflake): Promise<boolean> {
	if (!env.DEVELOPER_IDS.includes(userId)) return false;

	return (await dashboardRedis?.exists(developerModeKey(userId))) === 1;
}

/**
 * Reads whether the user may use developer mode and has it on, after changing it when asked.
 *
 * @param request The user, and whether to turn it on or off.
 * @returns The mode as it is now.
 * @throws DashboardError when someone else tries to change it.
 */
export async function setDeveloperMode(
	request: RequestOutput<typeof rpcRequestDeveloperMode>
): Promise<ResponseInput<typeof rpcRequestDeveloperMode>> {
	const { actor, isOn } = request;
	const isDeveloper = env.DEVELOPER_IDS.includes(actor);

	if (isOn !== undefined) {
		if (!isDeveloper)
			throw new DashboardError("Only Repaint's developers can use developer mode.");

		const key = developerModeKey(actor);

		if (isOn) await dashboardRedis?.set(key, "1", "PX", MODE_LIFETIME_MS);
		else await dashboardRedis?.del(key);

		log.info({ component: "dashboard", userId: actor, isOn }, "Developer mode changed.");
	}

	return { isDeveloper, isOn: await isDeveloperModeOn(actor) };
}

/**
 * Lists every server this worker has, for a developer with the mode on.
 *
 * @param request The user.
 * @returns The servers, or none for anyone else.
 */
export async function getDeveloperGuilds(
	request: RequestOutput<typeof rpcRequestDeveloperGuilds>
): Promise<ResponseInput<typeof rpcRequestDeveloperGuilds>> {
	if (!(await isDeveloperModeOn(request.actor))) return [];

	return [...client.state.guilds.keys()].flatMap(id => {
		const guild = client.state.guilds.peek(id);

		return guild
			? [{ id, name: guild.name, icon: guild.icon ?? null, available: !guild.unavailable }]
			: [];
	});
}
