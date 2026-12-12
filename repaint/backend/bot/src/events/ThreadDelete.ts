import { Events, ThreadChannel } from "@repaint/discord-core";
import { captureError } from "@lib/Utils.js";
import { Logging } from "@lib/Logging.js";
import { EventListener } from "@handlers/Events.js";

export default class ThreadDelete extends EventListener<typeof Events.ThreadDelete> {
	public constructor() {
		super(Events.ThreadDelete);
	}

	public async execute(thread: ThreadChannel | null): Promise<void> {
		try {
			await Logging.channel({ event: "Delete", channel: thread });
		} catch (error) {
			captureError(error, "Process ThreadDelete logging.", { guildId: thread?.guildId });
		}
	}
}
