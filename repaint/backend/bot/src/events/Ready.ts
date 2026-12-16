import { Events, Client } from "@repaint/discord-core";
import { captureError } from "@lib/Utils.js";
import { log, dashboard, plugins } from "@root/Runtime.js";
import { startJobs } from "@root/Jobs.js";
import { shutdown } from "@root/Lifecycle.js";
import { CommandManager } from "@handlers/CommandManager.js";
import { EventListener } from "@handlers/Events.js";

export default class Ready extends EventListener<typeof Events.Ready> {
	public constructor() {
		super(Events.Ready, true);
	}

	public async execute(readyClient: Client): Promise<void> {
		try {
			await dashboard?.start();
			await plugins?.start();
		} catch (error) {
			captureError(error, "Failed to start answering the dashboard and plugins.");
			await shutdown(1);
		}

		startJobs();

		log.info(
			{
				component: "client",
				userId: readyClient.user.id,
				username: readyClient.user.username
			},
			`Logged in as @${readyClient.user.username}.`
		);

		// Discord can hold this up for a long time when it's rate limited, so nothing waits for it.
		// The commands registered last keep working meanwhile.
		await CommandManager.registerApplicationCommands().catch(error =>
			captureError(error, "Failed to synchronize application commands.", {
				manager: "commands"
			})
		);
	}
}
