import type { GatewayInteractionCreateDispatchData } from "@discordjs/core";
import type Client from "../Client.js";

import { Events } from "../Events.js";
import { transformInteraction } from "../structures/interactions/index.js";

/**
 * Transforms an interaction-create dispatch into its concrete interaction
 * structure and emits it.
 *
 * @param data The interaction-create payload received from Discord.
 * @param client The client that received the payload.
 * @returns The result of emitting the interaction-create event.
 */
export default function InteractionCreate(
	data: GatewayInteractionCreateDispatchData,
	client: Client
) {
	return client.emit(Events.InteractionCreate, transformInteraction(client, data));
}
