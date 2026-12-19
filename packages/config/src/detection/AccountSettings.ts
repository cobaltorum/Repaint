import { z } from "zod";

import type { Immutable } from "./Types.js";

/**
 * The parts of a member's profile account content can read.
 */
export const ACCOUNT_SURFACES = [
	"username",
	"display_name",
	"nickname",
	"avatar",
	"server_avatar",
	"avatar_decoration",
	"banner",
	"server_banner",
	"server_tag",
	"custom_status"
] as const;

/**
 * A part of a member's profile.
 */
export type AccountSurface = (typeof ACCOUNT_SURFACES)[number];

/**
 * A surface's switch, off by default.
 */
const SWITCH = z.boolean().default(false);

/**
 * Which parts of members' profiles are read, each with its own switch, and what's kept of them.
 */
export const AccountContentSchema = z.object({
	/** Each surface's switch. One switch covers both avatar decorations. */
	surfaces: z
		.object({
			username: SWITCH,
			display_name: SWITCH,
			nickname: SWITCH,
			avatar: SWITCH,
			server_avatar: SWITCH,
			avatar_decoration: SWITCH,
			banner: SWITCH,
			server_banner: SWITCH,
			server_tag: SWITCH,
			custom_status: SWITCH
		})
		.prefault({}),

	/** The most of the day's scans, the minute's, and the queue's places accounts take, in %. */
	scan_share_percent: z.number().int().min(1).max(50).default(25),

	/** How long a name a member took stays in their history, in days. */
	history_days: z.number().int().min(1).max(365).default(90),

	/** Whether an identical image seen again within the hour reuses its answer. */
	reuse_images: SWITCH
});

/**
 * Which parts of members' profiles are read.
 */
export type AccountContentSettings = Immutable<z.output<typeof AccountContentSchema>>;

/**
 * Lists the surfaces a server reads.
 *
 * @param config The server's detection settings.
 * @returns The surfaces switched on.
 */
export function activeSurfaces(config: {
	readonly account_content: AccountContentSettings;
}): AccountSurface[] {
	return ACCOUNT_SURFACES.filter(surface => config.account_content.surfaces[surface]);
}
