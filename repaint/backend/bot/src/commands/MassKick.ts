import { MassPunishmentCommand } from "@lib/infractions/MassPunishments.js";

export default class MassKick extends MassPunishmentCommand {
	public constructor() {
		super({
			name: "masskick",
			description: "Kick up to 10 members at once, each with their own reason.",
			examples: ["@member Spamming\n@member @member Advertising"]
		});
	}
}
