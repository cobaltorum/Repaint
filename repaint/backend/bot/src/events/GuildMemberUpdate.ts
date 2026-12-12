import { Events, Member } from "@repaint/discord-core";
import { captureError } from "@lib/Utils.js";
import { ConfigManager } from "@config/ConfigManager.js";
import { EventListener } from "@handlers/Events.js";
import { Logging } from "@lib/Logging.js";
import { NameRuleManager } from "@lib/NameRules.js";
import { RiskManager } from "@lib/detection/managers/RiskManager.js";
import { AccountManager } from "@lib/detection/managers/AccountManager.js";

export default class GuildMemberUpdate extends EventListener<typeof Events.GuildMemberUpdate> {
	public constructor() {
		super(Events.GuildMemberUpdate);
	}

	public async execute(oldMember: Member | null, member: Member): Promise<void> {
		RiskManager.memberRenamed(oldMember, member);
		AccountManager.memberUpdated(oldMember, member);

		// Logging and name rules are independent, so name rules don't wait on a webhook.
		const logging = Logging.member({
			event: "Update",
			guildId: member.guildId,
			userId: member.id,
			member,
			before: oldMember
		}).catch(error => {
			captureError(error, "Process GuildMemberUpdate logging.", {
				guildId: member.guildId
			});
		});

		const nameRules =
			oldMember && oldMember.displayName === member.displayName
				? null
				: ConfigManager.getGuildConfig(member.guildId)
						.then(config => NameRuleManager.check(member, config))
						.catch(error => {
							captureError(error, "Process GuildMemberUpdate name rules.", {
								guildId: member.guildId
							});
						});

		await Promise.all([logging, nameRules]);
	}
}
