import { z } from "zod";

import type { DashboardAccountLink, DashboardCaseSummary, DashboardPerson } from "./Cases.js";
import type { DashboardEvidence } from "./Evidence.js";
import type { DashboardLiveSignal } from "./Live.js";

/**
 * The sections of a member's page, in the order it lists them.
 */
export const MEMBER_SECTIONS = [
	"cases",
	"signals",
	"infractions",
	"notes",
	"names",
	"links"
] as const;

/**
 * A section of a member's page.
 */
export type DashboardMemberSection = (typeof MEMBER_SECTIONS)[number];

/**
 * How many entries a section shows at a time.
 */
export const MEMBER_PAGE_SIZE = 20;

/**
 * Which member's page to read, and which section and page of it.
 */
export const DashboardMemberQuery = z.object({
	/** The member, present or gone. */
	memberId: z.string().regex(/^\d{17,20}$/),

	/** The section. */
	section: z.enum(MEMBER_SECTIONS),

	/** The page, from 1. */
	page: z.number().int().min(1).max(100_000)
});

/**
 * Which member's page to read, and which section and page of it.
 */
export type DashboardMemberQuery = z.infer<typeof DashboardMemberQuery>;

/**
 * What a moderator searched members by: a name, an ID, or a mention.
 */
export const DashboardMemberSearch = z.string().trim().min(1).max(64);

/**
 * One of a member's infractions.
 */
export interface DashboardInfraction {
	/** The infraction's ID. */
	readonly id: number;

	/** What was done. */
	readonly action: string;

	/** Why, where a reason was given. */
	readonly reason: string | null;

	/** Who did it. */
	readonly by: DashboardPerson;

	/** When. */
	readonly at: number;

	/** When it ends, where it does. */
	readonly expiresAt: number | null;

	/** Its evidence, the oldest first. */
	readonly evidence: readonly DashboardEvidence[];
}

/**
 * A moderator's note about a member.
 */
export interface DashboardModeratorNote {
	/** The note's ID. */
	readonly id: number;

	/** What it says. */
	readonly content: string;

	/** Who wrote it. */
	readonly by: DashboardPerson;

	/** When. */
	readonly at: number;

	/** When it was last edited, where it was. */
	readonly editedAt: number | null;
}

/**
 * A name a member had.
 */
export interface DashboardMemberName {
	/** The name's ID. */
	readonly id: number;

	/** Where it was, such as "Nickname". */
	readonly surface: string;

	/** The name. */
	readonly value: string;

	/** When it was first seen. */
	readonly firstSeenAt: number;
}

/**
 * Why a section isn't shown to this viewer.
 */
export type DashboardHiddenSection = "infractions" | "notes" | "unconfirmed";

/**
 * The open section of a member's page.
 */
export type DashboardMemberContent =
	| { readonly section: "cases"; readonly items: readonly DashboardCaseSummary[] }
	| { readonly section: "signals"; readonly items: readonly DashboardLiveSignal[] }
	| { readonly section: "infractions"; readonly items: readonly DashboardInfraction[] }
	| { readonly section: "notes"; readonly items: readonly DashboardModeratorNote[] }
	| { readonly section: "names"; readonly items: readonly DashboardMemberName[] }
	| { readonly section: "links"; readonly items: readonly DashboardAccountLink[] }
	| { readonly section: "hidden"; readonly why: DashboardHiddenSection };

/**
 * A member's page.
 */
export interface DashboardMember {
	/** Who they are. */
	readonly person: DashboardPerson;

	/** When their account was made. */
	readonly createdAt: number;

	/** Whether they're in the server now. */
	readonly isMember: boolean;

	/** When they joined, where they're in the server and Discord said. */
	readonly joinedAt: number | null;

	/** How many of their cases are open. */
	readonly openCases: number;

	/** How many entries each section holds, or null for one this viewer can't see. */
	readonly counts: Readonly<Record<DashboardMemberSection, number | null>>;

	/** The open section. */
	readonly content: DashboardMemberContent;

	/** The section's page, from 1. */
	readonly page: number;

	/** How many entries a page holds. */
	readonly pageSize: number;
}
