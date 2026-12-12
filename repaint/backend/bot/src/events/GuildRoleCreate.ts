import { Events, Role } from "@repaint/discord-core";
import { captureError } from "@lib/Utils.js";
import { Logging } from "@lib/Logging.js";
import { EventListener } from "@handlers/Events.js";

export default class GuildRoleCreate extends EventListener<typeof Events.GuildRoleCreate> {
	public constructor() {
		super(Events.GuildRoleCreate);
	}

	public async execute(role: Role): Promise<void> {
		try {
			await Logging.role({
				event: "Create",
				guildId: role.guildId,
				roleId: role.id,
				role
			});
		} catch (error) {
			captureError(error, "Process GuildRoleCreate logging.", { guildId: role.guildId });
		}
	}
}
