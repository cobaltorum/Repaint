import type { GatewayReadyDispatchData } from "@discordjs/core";
import type Client from "../Client.js";

/**
 * Initializes the client's application and current-user properties from one
 * gateway shard's ready payload.
 *
 * @remarks The client emits its aggregate ready event only after every gateway
 * shard assigned to the process has completed this initialization.
 *
 * @param data The ready payload received from Discord.
 * @param client The client that received the payload.
 * @returns Nothing.
 */
export default function Ready({ user, application }: GatewayReadyDispatchData, client: Client) {
	const currentUser = client.state.users.upsert(user.id, user);

	Object.defineProperty(client, "applicationId", {
		value: application.id,
		writable: false,
		enumerable: false,
		configurable: true
	});

	Object.defineProperty(client, "user", {
		value: currentUser,
		writable: false,
		enumerable: false,
		configurable: true
	});
}
