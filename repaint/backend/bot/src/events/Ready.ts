import { Events, Client } from "@repaint/discord-core";
import { captureError } from "@lib/Utils.js";
import { log, plugins } from "@root/Runtime.js";
import { startDashboardApi } from "@root/DashboardApi.js";
import { startJobs } from "@root/Jobs.js";
import { shutdown } from "@root/Lifecycle.js";
import { EventListener } from "@handlers/Events.js";
import { GuildCommandManager } from "@handlers/Registration.js";

export default class Ready extends EventListener<typeof Events.Ready> {
	public constructor() {
		super(Events.Ready, true);
	}

	public async execute(readyClient: Client): Promise<void> {
		try {
			await startDashboardApi();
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

		await GuildCommandManager.start();
	}
}
