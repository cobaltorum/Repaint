import { Events, Role } from "@repaint/discord-core";
import { captureError } from "@lib/Utils.js";
import { Logging } from "@lib/Logging.js";
import { EventListener } from "@handlers/Events.js";

export default class GuildRoleUpdate extends EventListener<typeof Events.GuildRoleUpdate> {
	public constructor() {
		super(Events.GuildRoleUpdate);
	}

	public async execute(oldRole: Role | null, role: Role): Promise<void> {
		try {
			await Logging.role({
				event: "Update",
				guildId: role.guildId,
				roleId: role.id,
				role,
				before: oldRole
			});
		} catch (error) {
			captureError(error, "Process GuildRoleUpdate logging.", { guildId: role.guildId });
		}
	}
}
