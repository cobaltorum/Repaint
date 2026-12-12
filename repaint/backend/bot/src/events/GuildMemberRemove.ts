import { Events, Member } from "@repaint/discord-core";
import { captureError } from "@lib/Utils.js";
import { EventListener } from "@handlers/Events.js";
import { Logging } from "@lib/Logging.js";
import { AccountManager } from "@lib/detection/managers/AccountManager.js";
import { StatusManager } from "@lib/detection/managers/StatusManager.js";

export default class GuildMemberRemove extends EventListener<typeof Events.GuildMemberRemove> {
	public constructor() {
		super(Events.GuildMemberRemove);
	}

	public async execute(member: Member | null, guildId: string, userId: string): Promise<void> {
		AccountManager.memberLeft(guildId, userId);
		StatusManager.memberLeft(guildId, userId);

		try {
			await Logging.member({ event: "Leave", guildId, userId, member });
		} catch (error) {
			captureError(error, "Process GuildMemberRemove logging.", { guildId });
		}
	}
}
