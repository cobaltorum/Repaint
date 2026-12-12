import { AutoModerationActionExecution as NativeExecution, Events } from "@repaint/discord-core";
import { captureError } from "@lib/Utils.js";
import { ConfigManager } from "@config/ConfigManager.js";
import { EventListener } from "@handlers/Events.js";
import { AutomodManager } from "@lib/Automod.js";

export default class AutoModerationActionExecution extends EventListener<
	typeof Events.AutoModerationActionExecution
> {
	public constructor() {
		super(Events.AutoModerationActionExecution);
	}

	public async execute(execution: NativeExecution): Promise<void> {
		try {
			const config = await ConfigManager.getGuildConfig(execution.guildId);
			await AutomodManager.processNative(execution, config);
		} catch (error) {
			captureError(error, "Process a native automod execution.", {
				guildId: execution.guildId,
				channelId: execution.channelId ?? undefined,
				targetId: execution.userId,
				ruleId: execution.ruleId
			});
		}
	}
}
