import { createServerFn } from "@tanstack/react-start";
import { rpcRequestSavedPermissions, rpcRequestUnlockServer } from "@repaint/dashboard-contracts";
import { z } from "zod";
import { authorize, callBot, enforceRateLimit } from "./Bot";
import {
	COMMAND_PERMISSIONS_SCOPE,
	createDiscordAuthorizationURL,
	exchangeDiscordAuthorizationCode,
	fetchDiscordUser,
	setCommandPermissions
} from "./Discord";
import { log } from "./Environment";
import { consumeOAuthState, createOAuthState, verifyMutation } from "./Session";
import { syncedServer } from "@/lib/PermissionSync";

/**
 * How many syncs one person may start, which is more than trying again a few times takes.
 */
const SyncRateLimit = { maximum: 10, window: 10 * 60_000 } as const;

/**
 * Starts setting a locked server's v1 command permissions again. Only a member's own sign-in may
 * set them, so Discord asks the member for that.
 *
 * @returns Discord's authorization page.
 */
export const beginPermissionSync = createServerFn({ method: "POST" })
	.validator(
		z.object({ guildId: z.string().regex(/^\d{17,20}$/), csrfToken: z.string().max(128) })
	)
	.handler(async ({ data }): Promise<string> => {
		const { session, guild } = await authorize(data.guildId, true);

		verifyMutation(session, data.csrfToken);
		await enforceRateLimit("permission-sync", session.id, SyncRateLimit);

		// Asked for now too, so what would stop the sync shows before Discord asks for anything.
		await callBot(rpcRequestSavedPermissions, { guildId: guild.id, actor: session.user.id });

		return createDiscordAuthorizationURL(
			createOAuthState(guild.id),
			`identify ${COMMAND_PERMISSIONS_SCOPE}`
		);
	});

/**
 * Sets a locked server's command permissions with the sign-in Discord just gave, then has the bot
 * check them and unlock the server. The sign-in is used for this alone and never stored.
 *
 * @returns Why it failed, in words for the member, or null when the server is unlocked.
 */
export const completePermissionSync = createServerFn({ method: "GET" })
	.validator(z.object({ code: z.string().min(1).max(512), state: z.string().max(128) }))
	.handler(async ({ data }): Promise<string | null> => {
		const guildId = syncedServer(data.state);

		if (!guildId || !consumeOAuthState(data.state))
			return "This sync expired or was already used. Start it again from the Commands page.";

		try {
			const { session } = await authorize(guildId, true);
			const request = { guildId, actor: session.user.id };
			const { accessToken } = await exchangeDiscordAuthorizationCode(data.code);
			const user = await fetchDiscordUser(accessToken);

			if (user.id !== session.user.id)
				return "You authorized a different Discord account than the one you're signed in with. Switch accounts on Discord, then try again.";

			for (const command of await callBot(rpcRequestSavedPermissions, request)) {
				if (!command.permissions.length) continue;

				const problem = await setCommandPermissions(accessToken, guildId, command);
				if (problem) return problem;
			}

			await callBot(rpcRequestUnlockServer, request);
			log.info({ userId: user.id, guildId }, "Synced command permissions from v1.");

			return null;
		} catch (error) {
			log.error({ err: error, guildId }, "Syncing command permissions failed.");

			return error instanceof Error ? error.message : "Discord didn't answer. Try again.";
		}
	});
