import { MessageFlags } from "@discordjs/core";
import { ResponseRenderResult } from "@repaint/responses";
import { ModalSubmitInteraction } from "@repaint/discord-core";
import { client } from "@root/Runtime.js";

/**
 * Shows a punishment given from a report or a case, then offers to close what it came from in a
 * separate message, so closing it is one click away and keeping it open removes only the offer.
 *
 * @param interaction The deferred form submission the punishment came from.
 * @param response The punishment's own reply.
 * @param offer The offer to close.
 * @returns The punishment's reply when there's nothing to offer, or null once both are sent.
 */
export async function offerToClose(
	interaction: ModalSubmitInteraction<"guild">,
	response: ResponseRenderResult,
	offer: ResponseRenderResult
): Promise<ResponseRenderResult | null> {
	// A refused or failed punishment leaves nothing to close for it.
	if (response.status !== "ready" || response.type === "error" || offer.status !== "ready")
		return response;

	await client.editInteractionReply(interaction, response.body);
	await client.createInteractionFollowUp(interaction, {
		...offer.body,
		flags: Number(offer.body.flags ?? 0) | MessageFlags.Ephemeral
	});

	return null;
}
