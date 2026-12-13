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

	/** Whether it's a link or a piece of text. A link is always an http or https URL. */
	readonly kind: "Link" | "Text";

	/** The link or the text. */
	readonly content: string;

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
