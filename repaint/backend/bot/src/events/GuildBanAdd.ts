import { Snowflake } from "@discordjs/core";
import { Events, Ban } from "@repaint/discord-core";
import { ConfigManager } from "@config/ConfigManager.js";
import { MessageDeletions } from "@lib/MessageDeletions.js";
import { EventListener } from "@handlers/Events.js";
import { MessageReportManager } from "@lib/reports/MessageReports.js";
import { BanRequestManager } from "@lib/BanRequests.js";
import { RiskManager } from "@lib/detection/managers/RiskManager.js";
import { AltLinkManager } from "@lib/detection/managers/AltLinkManager.js";

export default class GuildBanAdd extends EventListener<typeof Events.GuildBanAdd> {
	public constructor() {
		super(Events.GuildBanAdd);
	}

	public async execute(ban: Ban, guildId: Snowflake): Promise<void> {
		// A ban may purge messages that reports are about; its audit log entry names who banned.
		MessageDeletions.observeBan(guildId, ban.user.id, null);
		RiskManager.memberBanned(guildId, ban.user);
		AltLinkManager.memberBanned(guildId, ban.user.id);

		const config = await ConfigManager.getGuildConfig(guildId);

		await Promise.all([
			BanRequestManager.resolveExternalBan(guildId, ban.user, config),
			MessageReportManager.resolveExternalBan(guildId, ban.user, config)
		]);
	}
}
