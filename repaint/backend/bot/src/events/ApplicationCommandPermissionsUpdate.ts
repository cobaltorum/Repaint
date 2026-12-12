import { Events, GuildApplicationCommandPermissions } from "@repaint/discord-core";
import { ConfigManager } from "@config/ConfigManager.js";
import { EventListener } from "@handlers/Events.js";

export default class ApplicationCommandPermissionsUpdate extends EventListener<
	typeof Events.ApplicationCommandPermissionsUpdate
> {
	public constructor() {
		super(Events.ApplicationCommandPermissionsUpdate);
	}

	/**
	 * Replaces the cached permission overwrites for an application command.
	 *
	 * @param data The complete permission update dispatched by Discord.
	 */
	public async execute(data: GuildApplicationCommandPermissions): Promise<void> {
		const config = await ConfigManager.getGuildConfig(data.guildId);

		config.setApplicationCommandPermissions(data.id, data.permissions);
	}
}
