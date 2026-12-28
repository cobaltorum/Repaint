import { MassPunishmentCommand } from "@lib/infractions/MassPunishments.js";

export default class MassUnban extends MassPunishmentCommand {
	public constructor() {
		super({
			name: "massunban",
			description: "Unban up to 10 users at once.",
			examples: ["123456789012345678 Appeal accepted"]
		});
	}
}
