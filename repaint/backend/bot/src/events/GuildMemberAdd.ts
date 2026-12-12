import { Events, Member } from "@repaint/discord-core";
import { captureError } from "@lib/Utils.js";
import { ConfigManager } from "@config/ConfigManager.js";
import { EventListener } from "@handlers/Events.js";
import { Logging } from "@lib/Logging.js";
import { JoinProtectionManager } from "@lib/JoinProtection.js";
import { NameRuleManager } from "@lib/NameRules.js";
import { RiskManager } from "@lib/detection/managers/RiskManager.js";
import { AltLinkManager } from "@lib/detection/managers/AltLinkManager.js";
import { AccountManager } from "@lib/detection/managers/AccountManager.js";

export default class GuildMemberAdd extends EventListener<typeof Events.GuildMemberAdd> {
	public constructor() {
		super(Events.GuildMemberAdd);
	}

	public async execute(member: Member): Promise<void> {
		// Before join protection, which may remove them. It doesn't wait for this.
		RiskManager.memberJoined(member);
		AltLinkManager.memberJoined(member);
		AccountManager.memberJoined(member);

		// Join protection must act fast during a raid, so it doesn't wait on the join log's webhook.
		const logging = Logging.member({
			event: "Join",
			guildId: member.guildId,
			userId: member.id,
			member
		}).catch(error => {
			captureError(error, "Process GuildMemberAdd logging.", { guildId: member.guildId });
		});

		const protection = (async () => {
			const config = await ConfigManager.getGuildConfig(member.guildId);
			const isRemoved = await JoinProtectionManager.handleJoin(member, config);

			if (!isRemoved) await NameRuleManager.check(member, config);
		})().catch(error => {
			captureError(error, "Process GuildMemberAdd join protection.", {
				guildId: member.guildId
			});
		});

		await Promise.all([logging, protection]);
	}
}
