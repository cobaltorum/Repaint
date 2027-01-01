import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";

import {
	beginSignIn,
	erasureSettings,
	finishSignIn,
	forgetIdentity,
	readIdentity,
	storeRequest,
	type ErasureIdentity
} from "@/server/Erasure";

/** Where the erasure page stands for this visitor. */
export type ErasureState =
	| { readonly status: "off" }
	| { readonly status: "signed_out" }
	| { readonly status: "signed_in"; readonly identity: ErasureIdentity };

/**
 * Reads where the erasure page stands: off, waiting for Discord, or ready for the form.
 */
export const getErasureState = createServerFn({ method: "GET" }).handler((): ErasureState => {
	const settings = erasureSettings();
	if (!settings) return { status: "off" };

	const identity = readIdentity(settings);

	return identity ? { status: "signed_in", identity } : { status: "signed_out" };
});

/**
 * Starts signing in with Discord, so the request is known to come from the account's owner.
 *
 * @returns Discord's authorization page.
 */
export const startErasureSignIn = createServerFn({ method: "POST" }).handler((): string => {
	const settings = erasureSettings();
	if (!settings) throw new Error("Requests by form aren't available. Email us instead.");

	return beginSignIn(settings);
});

/**
 * Finishes signing in with Discord.
 *
 * @returns Whether it worked.
 */
export const finishErasureSignIn = createServerFn({ method: "POST" })
	.validator(z.object({ code: z.string().min(1).max(512), state: z.string().min(1).max(128) }))
	.handler(async ({ data }): Promise<boolean> => {
		const settings = erasureSettings();
		if (!settings) return false;

		return (await finishSignIn(settings, data.code, data.state).catch(() => null)) !== null;
	});

/**
 * Sends the erasure request for whoever signed in.
 *
 * @returns "sent", or "waiting" when they already have a request waiting.
 */
export const sendErasureRequest = createServerFn({ method: "POST" })
	.validator(z.object({ note: z.string().max(2_000) }))
	.handler(async ({ data }): Promise<"sent" | "waiting"> => {
		const settings = erasureSettings();
		const identity = settings ? readIdentity(settings) : null;

		if (!settings || !identity) throw new Error("Sign in with Discord again, then send it.");

		const isStored = await storeRequest(settings, identity, data.note.trim());
		forgetIdentity(settings);

		return isStored ? "sent" : "waiting";
	});
