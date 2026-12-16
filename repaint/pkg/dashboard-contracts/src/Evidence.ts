import { z } from "zod";

import type { DashboardPerson } from "./Cases.js";

/**
 * A Discord ID.
 */
const Snowflake = z.string().regex(/^\d{17,20}$/);

/**
 * One piece of evidence on an infraction. Times are in milliseconds since 1970.
 */
export interface DashboardEvidence {
	/** The evidence's ID, which deleting it takes. */
	readonly id: number;

	/**
	 * Whether it's a link, a piece of text, or files in the server's evidence channel. A link is
	 * always an http or https URL.
	 */
	readonly kind: "Link" | "Text" | "Media";

	/** The link, the text, or the link to the message holding the files. */
	readonly content: string;

	/** How many files it has, 0 unless it's media. */
	readonly files: number;

	/** Who added it. */
	readonly by: DashboardPerson;

	/** When it was added. */
	readonly at: number;
}

/**
 * A piece of evidence with the infraction it belongs to, as the Evidence page lists it.
 */
export interface DashboardEvidenceEntry extends DashboardEvidence {
	/** The infraction. */
	readonly infraction: {
		/** Its ID. */
		readonly id: number;

		/** What was done. */
		readonly action: string;

		/** Who it was done to. */
		readonly target: DashboardPerson;
	};
}

/**
 * What someone accepts before a server saves files as evidence. The dashboard shows this wording
 * and the bot records which version was accepted, so both read it from here. Raise the version
 * whenever the wording's meaning changes, and servers are asked again the next time they save.
 */
export const MEDIA_EVIDENCE_WARNING = {
	version: 1,
	title: "Save files as evidence?",
	paragraphs: [
		"Repaint will copy files moderators give as evidence into a channel in your server. They can include explicit or disturbing material. Your server is responsible for what's kept there, who can see it, and following Discord's rules and the law.",
		"Use a channel only staff who need it can see, and make it age-restricted. Never keep illegal content, such as sexual content involving minors. Report it to Discord and delete it.",
		"Repaint saves that you accepted this for the server, with your Discord account's ID and the time."
	],
	confirm: "I accept, for this server"
} as const;

/**
 * Which evidence the Evidence page lists.
 */
export const DashboardEvidenceFilter = z.object({
	/** Only evidence on infractions given to this member or user. */
	targetId: Snowflake.optional(),

	/** Only evidence this person added. */
	authorId: Snowflake.optional(),

	/** Only this infraction's evidence. */
	infractionId: z.number().int().min(1).max(2_147_483_647).optional()
});

/**
 * Which evidence the Evidence page lists.
 */
export type DashboardEvidenceFilter = z.infer<typeof DashboardEvidenceFilter>;

/**
 * A page of the Evidence page.
 */
export interface DashboardEvidenceList {
	/** The evidence, the newest first. */
	readonly entries: readonly DashboardEvidenceEntry[];

	/** How many match, over every page. */
	readonly total: number;

	/** The page, which is the last one when the one asked for is past it. */
	readonly page: number;

	/** How many entries a page lists. */
	readonly pageSize: number;

	/** Whether the viewer may delete evidence. */
	readonly canManage: boolean;
}

/**
 * What deleting evidence did.
 */
export interface DashboardEvidenceDeletion {
	/** How many pieces were deleted. Ones already gone aren't counted. */
	readonly deleted: number;
}
