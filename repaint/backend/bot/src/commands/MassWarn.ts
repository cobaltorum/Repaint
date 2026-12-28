import { MassPunishmentCommand } from "@lib/infractions/MassPunishments.js";

export default class MassWarn extends MassPunishmentCommand {
	public constructor() {
		super({
			name: "masswarn",
			description: "Warn up to 10 members at once, each with their own reason.",
			examples: ["@member Spamming emotes\n@member @member 7d Advertising"]
		});
	}
}
