import { Events, ThreadChannel } from "@repaint/discord-core";
import { captureError } from "@lib/Utils.js";
import { Logging } from "@lib/Logging.js";
import { EventListener } from "@handlers/Events.js";

export default class ThreadUpdate extends EventListener<typeof Events.ThreadUpdate> {
	public constructor() {
		super(Events.ThreadUpdate);
	}

	public async execute(oldThread: ThreadChannel | null, thread: ThreadChannel): Promise<void> {
		try {
			await Logging.channel({ event: "Update", channel: thread, before: oldThread });
		} catch (error) {
			captureError(error, "Process ThreadUpdate logging.", { guildId: thread?.guildId });
		}
	}
}
