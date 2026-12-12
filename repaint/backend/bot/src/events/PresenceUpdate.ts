import { Events, Presence } from "@repaint/discord-core";
import { EventListener } from "@handlers/Events.js";
import { StatusManager } from "@lib/detection/managers/StatusManager.js";

/**
 * Hears members' custom statuses. Presences arrive only where the gateway relay reads custom
 * statuses, cut down to them.
 */
export default class PresenceUpdate extends EventListener<typeof Events.PresenceUpdate> {
	public constructor() {
		super(Events.PresenceUpdate);
	}

	public async execute(_: Presence | null, presence: Presence): Promise<void> {
		StatusManager.presenceChanged(presence);
	}
}
