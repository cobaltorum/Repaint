import { Events, ThreadChannel } from "@repaint/discord-core";
import { captureError } from "@lib/Utils.js";
import { Logging } from "@lib/Logging.js";
import { EventListener } from "@handlers/Events.js";

export default class ThreadCreate extends EventListener<typeof Events.ThreadCreate> {
	public constructor() {
		super(Events.ThreadCreate);
	}

	public async execute(thread: ThreadChannel, newlyCreated: boolean): Promise<void> {
		try {
			if (newlyCreated) await Logging.channel({ event: "Create", channel: thread });
		} catch (error) {
			captureError(error, "Process ThreadCreate logging.", { guildId: thread?.guildId });
		}
	}
}
