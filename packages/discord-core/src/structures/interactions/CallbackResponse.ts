import type {
	InteractionResponseType,
	InteractionType,
	RESTPostAPIInteractionCallbackWithResponseResult,
	Snowflake
} from "@discordjs/core";
import type Client from "../../Client.js";
import type { Message } from "../messages/index.js";

/**
 * The callback object returned with an interaction response.
 */
export type InteractionCallbackResponse = {
	/**
	 * The interaction ID.
	 */
	id: Snowflake;

	/**
	 * The interaction type.
	 */
	interactionType: InteractionType;

	/**
	 * The created response-message ID.
	 */
	responseMessageId: Snowflake | null;

	/**
	 * Whether the response message is still loading.
	 */
	responseMessageLoading: boolean;

	/**
	 * Whether the response message is ephemeral.
	 */
	responseMessageEphemeral: boolean;

	/**
	 * The launched activity instance ID.
	 */
	activityInstanceId: string | null;

	/**
	 * The callback resource type.
	 */
	responseType: InteractionResponseType | null;

	/**
	 * The message created or updated by the callback.
	 */
	message: Message | null;
};

/**
 * Transforms an interaction callback response.
 *
 * @param client The client that owns the response message.
 * @param data The raw callback response.
 * @param guildId The guild containing the response message, when known.
 * @returns The normalized callback response.
 */
export function transformInteractionCallbackResponse(
	client: Client,
	data: RESTPostAPIInteractionCallbackWithResponseResult,
	guildId?: Snowflake | null
): InteractionCallbackResponse {
	const message = data.resource?.message;

	return {
		id: data.interaction.id,
		interactionType: data.interaction.type,
		responseMessageId: data.interaction.response_message_id ?? null,
		responseMessageLoading: data.interaction.response_message_loading ?? false,
		responseMessageEphemeral: data.interaction.response_message_ephemeral ?? false,
		activityInstanceId:
			data.resource?.activity_instance?.id ??
			data.interaction.activity_instance_id ??
			null,
		responseType: data.resource?.type ?? null,
		message: message
			? client.state.messages.upsert(message.id, {
					...message,
					guild_id: guildId
				})
			: null
	};
}
