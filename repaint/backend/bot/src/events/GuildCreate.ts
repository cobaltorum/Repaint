import { Events, Guild } from "@repaint/discord-core";
import { ConfigManager } from "@config/ConfigManager.js";
import { EventListener } from "@handlers/Events.js";
import { GuildCommandManager } from "@handlers/Registration.js";

export default class GuildCreate extends EventListener<typeof Events.GuildCreate> {
	public constructor() {
		super(Events.GuildCreate);
	}

	/**
	 * Registers a server's commands when Repaint joins it, or joins it again. Servers that are only
	 * back from an outage have theirs, so nothing is sent.
	 *
	 * @param _guild The server.
	 * @param guildId The server's ID.
	 * @param unavailable Whether Discord can't reach the server.
	 */
	public async execute(
		_guild: Guild | null,
		guildId: string,
		unavailable: boolean
	): Promise<void> {
		if (unavailable) return;

		GuildCommandManager.check(await ConfigManager.getGuildConfig(guildId));
	}
}
