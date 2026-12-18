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
 * What a request about a locked server holds.
 */
const LockedServerSchema = z.object({
	guildId: z.string().regex(/^\d{17,20}$/),
	csrfToken: z.string().max(128)
});

/**
 * Starts setting a locked server's v1 command permissions again. Only a member's own sign-in may
 * set them, so Discord asks the member for that.
 *
 * @returns Discord's authorization page.
 */
export const beginPermissionSync = createServerFn({ method: "POST" })
	.validator(LockedServerSchema)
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
 * Unlocks a server without its v1 command permissions, for one that sets them from scratch.
 */
export const skipPermissionSync = createServerFn({ method: "POST" })
	.validator(LockedServerSchema)
	.handler(async ({ data }): Promise<void> => {
		const { session, guild } = await authorize(data.guildId, true);

		verifyMutation(session, data.csrfToken);
		await enforceRateLimit("permission-sync", session.id, SyncRateLimit);
		await callBot(rpcRequestUnlockServer, {
			guildId: guild.id,
			actor: session.user.id,
			shouldSkipSync: true
		});
		log.info({ userId: session.user.id, guildId: guild.id }, "Skipped syncing from v1.");
	});

/**
 * How far a sync is: the command being set, or null while the bot checks them all. It ends with the
 * server unlocked, or with why it isn't.
 */
export type SyncUpdate =
	| { readonly done: number; readonly total: number; readonly command: string | null }
	| { readonly isUnlocked: true }
	| { readonly problem: string };

/**
 * Sets a locked server's command permissions with the sign-in Discord just gave, then has the bot
 * check them and unlock the server. The sign-in is used for this alone and never stored.
 *
 * @returns How far it is, as it goes.
 * @throws When it can't start, with why in words for the member.
 */
export const completePermissionSync = createServerFn({ method: "POST" })
	.validator(z.object({ code: z.string().min(1).max(512), state: z.string().max(128) }))
	.handler(async ({ data }) => {
		const guildId = syncedServer(data.state);

		// Cookies can only change before the reply starts, so all of this comes first.
		if (!guildId || !consumeOAuthState(data.state))
			throw new Error("This sync expired or was already used. Start it again.");

		try {
			const { session } = await authorize(guildId, true);
			const { accessToken } = await exchangeDiscordAuthorizationCode(data.code);
			const user = await fetchDiscordUser(accessToken);

			if (user.id !== session.user.id)
				throw new Error(
					"You authorized a different Discord account than the one you're signed in with. Switch accounts on Discord, then try again."
				);

			const commands = await callBot(rpcRequestSavedPermissions, {
				guildId,
				actor: user.id
			});

			return syncPermissions(
				{ guildId, actor: user.id },
				accessToken,
				commands.filter(command => command.permissions.length)
			);
		} catch (error) {
			log.error({ err: error, guildId }, "Syncing command permissions failed.");
			throw error;
		}
	});

/**
 * Sets each command's permissions, then unlocks the server.
 *
 * @param request The server, and who syncs it.
 * @param accessToken The member's sign-in.
 * @param commands The commands to set.
 * @returns How far it is, as it goes.
 */
async function* syncPermissions(
	request: { readonly guildId: string; readonly actor: string },
	accessToken: string,
	commands: readonly Parameters<typeof setCommandPermissions>[2][]
): AsyncGenerator<SyncUpdate, void> {
	const total = commands.length;

	try {
		for (const [done, command] of commands.entries()) {
			yield { done, total, command: command.name };

			const problem = await setCommandPermissions(accessToken, request.guildId, command);

			if (problem) {
				yield { problem };
				return;
			}
		}

		yield { done: total, total, command: null };
		await callBot(rpcRequestUnlockServer, request);
		log.info(
			{ userId: request.actor, guildId: request.guildId },
			"Synced command permissions from v1."
		);
		yield { isUnlocked: true };
	} catch (error) {
		log.error(
			{ err: error, guildId: request.guildId },
			"Syncing command permissions failed."
		);
		yield {
			problem: error instanceof Error ? error.message : "Discord didn't answer. Try again."
		};
	}
}
