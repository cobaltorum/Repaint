import { Events, GatewayLifecycle } from "@repaint/discord-core";
import { log } from "@root/Runtime.js";
import { EventListener } from "@handlers/Events.js";

/**
 * Reports gateway transport and relay shard failures. The Redis transport recovers on its own,
 * resynchronizing when continuity is lost, so these are warnings rather than fatal errors.
 */
export default class GatewayError extends EventListener<typeof Events.GatewayError> {
	public constructor() {
		super(Events.GatewayError);
	}

	public execute(event: GatewayLifecycle): void {
		log.warn(
			{
				component: "gateway",
				shardId: event.shardId,
				reason: event.reason,
				err: event.error
			},
			"The gateway reported an error."
		);
	}
}
