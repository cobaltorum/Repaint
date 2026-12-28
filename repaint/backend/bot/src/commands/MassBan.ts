import { MassPunishmentCommand } from "@lib/infractions/MassPunishments.js";

export default class MassBan extends MassPunishmentCommand {
	public constructor() {
		super({
			name: "massban",
			description: "Ban up to 10 users at once, each with their own length and reason.",
			examples: ["@member 7d Harassment\n123456789012345678 Raiding"]
		});
	}
}
