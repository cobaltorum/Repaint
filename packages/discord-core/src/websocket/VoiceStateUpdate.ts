import type { GatewayVoiceStateUpdateDispatchData } from "@discordjs/core";
import type Client from "../Client.js";
import { Events } from "../Events.js";
import { cloneStructure } from "../structures/Utils.js";

/**
 * Updates a user's cached voice state and emits its previous and current values.
 *
 * @remarks Disconnected voice states are emitted and then removed from retained
 * state, keeping the cache limited to active voice connections.
 *
 * @param data The voice-state update received from Discord.
 * @param client The client that received the update.
 * @returns The pending event listener results.
 */
export default function VoiceStateUpdate(
	data: GatewayVoiceStateUpdateDispatchData,
	client: Client
) {
	const key = `${data.guild_id ?? "dm"}:${data.user_id}`;
	const cached = client.state.voiceStates.peek(key);
	const oldVoiceState =
		cached && client.listenerCount(Events.VoiceStateUpdate) > 0
			? cloneStructure(cached)
			: null;
	const newVoiceState = client.state.voiceStates.upsert(key, data);

	if (newVoiceState.channelId === null) client.state.voiceStates.delete(key);

	return client.emit(Events.VoiceStateUpdate, oldVoiceState, newVoiceState);
}
