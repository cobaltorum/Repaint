import { Events, Role } from "@repaint/discord-core";
import { captureError } from "@lib/Utils.js";
import { Logging } from "@lib/Logging.js";
import { EventListener } from "@handlers/Events.js";

export default class GuildRoleDelete extends EventListener<typeof Events.GuildRoleDelete> {
	public constructor() {
		super(Events.GuildRoleDelete);
	}

	public async execute(role: Role | null, guildId: string, id: string): Promise<void> {
		try {
			await Logging.role({ event: "Delete", guildId, roleId: id, role });
		} catch (error) {
			captureError(error, "Process GuildRoleDelete logging.", { guildId });
		}
	}
}
