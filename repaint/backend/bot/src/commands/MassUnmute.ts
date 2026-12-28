import { MassPunishmentCommand } from "@lib/infractions/MassPunishments.js";

export default class MassUnmute extends MassPunishmentCommand {
	public constructor() {
		super({
			name: "massunmute",
			description: "Unmute up to 10 members at once.",
			examples: ["@member @member Appeal accepted"]
		});
	}
}
