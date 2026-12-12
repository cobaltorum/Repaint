import { Snowflake } from "@discordjs/core";
import { Events, User } from "@repaint/discord-core";
import { EventListener } from "@handlers/Events.js";
import { RiskManager } from "@lib/detection/managers/RiskManager.js";
import { AltLinkManager } from "@lib/detection/managers/AltLinkManager.js";

/**
 * Notes a lifted ban, for Risk Analysis's quick returns.
 */
export default class GuildBanRemove extends EventListener<typeof Events.GuildBanRemove> {
	public constructor() {
		super(Events.GuildBanRemove);
	}

	/**
	 * Notes the lifted ban.
	 *
	 * @param user The account let back.
	 * @param guildId The server.
	 */
	public async execute(user: User, guildId: Snowflake): Promise<void> {
		RiskManager.memberUnbanned(guildId, user.id);
		AltLinkManager.memberUnbanned(guildId, user.id);
	}
}
