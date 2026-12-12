import type { APIVoiceRegion, APIVoiceState, Snowflake } from "@discordjs/core";
import type Client from "../../Client.js";
import { memberFromJSON, type MemberJSON, type MemberPayload } from "../guilds/index.js";
import type { VoiceState, VoiceStateJSON } from "./VoiceState.js";
import type { VoiceRegion } from "./VoiceRegion.js";
import {
	createStructure,
	createStructureFromJSON,
	defineCompactProperty,
	defineComputedProperty,
	defineStructureSerialization,
	parseStructureJSON
} from "../Utils.js";

/** Shared sparse fields for transformed voice states. */
const VoiceStatePrototype = {};

defineCompactProperty(VoiceStatePrototype, "guildId", null as VoiceState["guildId"]);
defineCompactProperty(VoiceStatePrototype, "channelId", null as VoiceState["channelId"]);
defineCompactProperty(VoiceStatePrototype, "member", null as VoiceState["member"]);
defineCompactProperty(VoiceStatePrototype, "deaf", false);
defineCompactProperty(VoiceStatePrototype, "mute", false);
defineCompactProperty(VoiceStatePrototype, "selfDeaf", false);
defineCompactProperty(VoiceStatePrototype, "selfMute", false);
defineCompactProperty(VoiceStatePrototype, "selfStream", false);
defineCompactProperty(VoiceStatePrototype, "selfVideo", false);
defineCompactProperty(VoiceStatePrototype, "suppress", false);
defineCompactProperty(VoiceStatePrototype, "requestToSpeakTimestamp", null as number | null);
defineComputedProperty<VoiceState, "requestToSpeakAt">(
	VoiceStatePrototype,
	"requestToSpeakAt",
	function (): Date | null {
		return this.requestToSpeakTimestamp === null
			? null
			: new Date(this.requestToSpeakTimestamp);
	}
);
defineStructureSerialization<VoiceState>(VoiceStatePrototype, [
	"guildId",
	"channelId",
	"userId",
	"member",
	"sessionId",
	"deaf",
	"mute",
	"selfDeaf",
	"selfMute",
	"selfStream",
	"selfVideo",
	"suppress",
	"requestToSpeakTimestamp",
	"requestToSpeakAt"
]);

/**
 * Transforms a Discord voice state into Client's normalized representation.
 *
 * @param client The client that owns the voice state.
 * @param data The raw voice state.
 * @returns The normalized voice state.
 */
export function transformVoiceState(client: Client, data: APIVoiceState): VoiceState {
	const guildId = data.guild_id ?? null;
	const requestToSpeakTimestamp = data.request_to_speak_timestamp
		? Date.parse(data.request_to_speak_timestamp)
		: null;
	const memberKey: `${Snowflake}:${Snowflake}` | null = guildId
		? `${guildId}:${data.user_id}`
		: null;
	const member =
		memberKey && data.member
			? client.state.members.upsert(memberKey, {
					...data.member,
					guild_id: guildId
				} as MemberPayload)
			: memberKey
				? (client.state.members.peek(memberKey) ?? null)
				: null;

	return createStructure(VoiceStatePrototype, client, {
		guildId,
		channelId: data.channel_id,
		userId: data.user_id,
		member,
		sessionId: data.session_id,
		deaf: data.deaf,
		mute: data.mute,
		selfDeaf: data.self_deaf,
		selfMute: data.self_mute,
		selfStream: data.self_stream ?? false,
		selfVideo: data.self_video,
		suppress: data.suppress,
		requestToSpeakTimestamp
	} as VoiceState);
}

/**
 * Restores a voice state previously produced by {@link VoiceState.toJSON}.
 *
 * @param client The client that will own the restored voice state.
 * @param data The serialized voice-state data.
 * @returns The restored voice-state structure.
 */
export function voiceStateFromJSON(client: Client, data: VoiceStateJSON | string): VoiceState {
	return createStructureFromJSON<VoiceState>(
		VoiceStatePrototype,
		client,
		parseStructureJSON(data),
		(field, value) =>
			field === "member" && value !== null
				? memberFromJSON(client, value as MemberJSON)
				: value
	);
}

/**
 * Transforms a Discord voice region.
 *
 * @param data The raw voice region.
 * @returns The normalized voice region.
 */
export function transformVoiceRegion(data: APIVoiceRegion): VoiceRegion {
	return {
		id: data.id,
		name: data.name,
		optimal: data.optimal,
		deprecated: data.deprecated,
		custom: data.custom
	};
}
