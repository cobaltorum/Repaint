import { MassPunishmentCommand } from "@lib/infractions/MassPunishments.js";

export default class MassMute extends MassPunishmentCommand {
	public constructor() {
		super({
			name: "massmute",
			description: "Mute up to 10 members at once, each with their own length and reason.",
			examples: ["@member 1h Spamming\n@member @member 1d Harassment"]
		});
	}
}
