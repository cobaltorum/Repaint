import { DetectionSubjectType, SignalSource } from "@repaint/database";
import { z } from "zod";

import { ACCOUNT_SURFACES } from "./AccountSettings.js";
import type { SignalKindDefinition } from "./Kinds.js";

/**
 * The most message text a content signal keeps.
 */
export const MAX_SIGNAL_CONTENT_LENGTH = 8_000;

/**
 * The most file links a content signal keeps. With the longest text and links, it still fits in
 * what a signal may hold.
 */
export const MAX_SIGNAL_FILES = 10;

/**
 * The longest file link a content signal keeps.
 */
export const MAX_FILE_URL_LENGTH = 512;

/**
 * Why a signal was stored without its flagged content. `sexual_minors` content is never kept.
 * `unchecked` content couldn't be screened for that, so it's treated the same way.
 */
export const WithheldReasonSchema = z.enum(["sexual_minors", "unchecked"]);

/**
 * Why a signal was stored without its flagged content.
 */
export type WithheldReason = z.infer<typeof WithheldReasonSchema>;

/**
 * What the screen of a flagged message's images said, taken while its frames were at hand.
 * `unchecked` is also what media that was read only in part gets. An alert links the files whatever
 * it said, except where the message's text is withheld.
 */
export const ImageScreenSchema = z.enum(["cleared", "unchecked", "sexual", "sexual_minors"]);

/**
 * What the screen of a message's images said.
 */
export type ImageScreen = z.infer<typeof ImageScreenSchema>;

/**
 * What made a sampled message likelier to be scanned.
 */
export const PickReasonSchema = z.enum([
	"priority_member",
	"moderator_mention",
	"shouting",
	"copied",
	"burst",
	"pile_on",
	"quick_edit",
	"peak"
]);

/**
 * What made a sampled message likelier to be scanned.
 */
export type PickReason = z.infer<typeof PickReasonSchema>;

/**
 * Everything that made a sampled message likelier to be scanned.
 */
export const PickReasonsSchema = z.array(PickReasonSchema).max(PickReasonSchema.options.length);

/**
 * The parts of a member's profile a finding was read from.
 */
export const AccountSurfacesSchema = z.array(z.enum(ACCOUNT_SURFACES)).max(ACCOUNT_SURFACES.length);

/**
 * The flagged content a content signal keeps.
 */
export const SignalTextContentSchema = z.object({
	/** Its text, empty for a message with only files. */
	text: z.string().max(MAX_SIGNAL_CONTENT_LENGTH),

	/** Discord's links to its files, kept because the message may be gone before anyone looks. */
	files: z.array(z.string().max(MAX_FILE_URL_LENGTH)).max(MAX_SIGNAL_FILES).optional()
});

/**
 * What OpenAI's moderation reports while it stands in for Jev. It only knows its own categories,
 * so its results can't count as a server's custom signals.
 */
export const MODERATION_FALLBACK_KIND: SignalKindDefinition = {
	kind: "repaint.content.openai",
	source: SignalSource.Content,
	label: "OpenAI moderation, while Jev is unavailable",
	subjects: [DetectionSubjectType.Message, DetectionSubjectType.Member],
	weight: 100,
	minConfidence: 0,
	expiresAfterMs: 86_400_000,
	evidence: z.object({
		/** OpenAI's category, such as `harassment`. */
		category: z.string().max(64),

		/** Its score, from 0 to 1. */
		score: z.number().min(0).max(1),

		/** Why the content isn't kept, when it isn't. */
		withheld: WithheldReasonSchema.optional(),

		/** The screen of the message's images, when it has any. */
		images: ImageScreenSchema.optional(),

		/** Whether its alert links every file the message had. */
		linked: z.boolean().optional(),

		/** What made sampling likelier to pick the message. */
		read_for: PickReasonsSchema.optional(),

		/** Whether it answers a question a flow asked Jev. */
		asked: z.boolean().optional(),

		/** The parts of a member's profile it was read from, for a finding about a profile. */
		account_surfaces: AccountSurfacesSchema.optional()
	}),
	content: SignalTextContentSchema
};

/**
 * An attempt to get a blocked term past a word filter. Jev scores it from the server's dictionaries
 * and AutoMod rules. A server's settings turn it on.
 */
export const FILTER_BYPASS_KIND: SignalKindDefinition = {
	kind: "repaint.content.filter_bypass",
	source: SignalSource.Content,
	label: "Filter bypass",
	subjects: [DetectionSubjectType.Message, DetectionSubjectType.Member],
	weight: 100,
	minConfidence: 0,
	expiresAfterMs: 86_400_000,
	// Shown outside the age gate too, so it never says which term was seen.
	evidence: z.object({
		/** What Jev scored the content, from 0 to 4. */
		score: z.number().min(0).max(4),

		/** The cutoff the score reached, as it was then. */
		cutoff: z.number().min(0).max(4),

		/** Why the content isn't kept, when it isn't. */
		withheld: WithheldReasonSchema.optional(),

		/** The screen of the message's images, when it has any. */
		images: ImageScreenSchema.optional(),

		/** Whether its alert links every file the message had. */
		linked: z.boolean().optional(),

		/** What made sampling likelier to pick the message. */
		read_for: PickReasonsSchema.optional(),

		/** Whether it answers a question a flow asked Jev. */
		asked: z.boolean().optional(),

		/** The parts of a member's profile it was read from, for a finding about a profile. */
		account_surfaces: AccountSurfacesSchema.optional()
	}),
	content: SignalTextContentSchema
};

/**
 * What OpenAI's moderation sees in an image Jev couldn't check. A server's settings turn it on.
 */
export const IMAGE_BACKUP_KIND: SignalKindDefinition = {
	kind: "repaint.content.image_backup",
	source: SignalSource.Content,
	label: "Backup image check",
	subjects: [DetectionSubjectType.Message],
	weight: 100,
	minConfidence: 0,
	expiresAfterMs: 86_400_000,
	evidence: z.object({
		/** OpenAI's category, such as `sexual`. */
		category: z.string().max(64),

		/** Its score, from 0 to 1. */
		score: z.number().min(0).max(1),

		/** Why the content isn't kept, when it isn't. */
		withheld: WithheldReasonSchema.optional(),

		/** The screen of the message's images. */
		images: ImageScreenSchema.optional(),

		/** Whether its alert links every file the message had. */
		linked: z.boolean().optional(),

		/** What made sampling likelier to pick the message. */
		read_for: PickReasonsSchema.optional()
	}),
	content: SignalTextContentSchema
};

/**
 * An image neither Jev nor OpenAI could check. It holds nothing about the image, and comes with
 * {@link IMAGE_BACKUP_KIND}.
 */
export const IMAGE_UNCHECKED_KIND: SignalKindDefinition = {
	kind: "repaint.content.image_unchecked",
	source: SignalSource.Content,
	label: "Image that couldn't be checked",
	subjects: [DetectionSubjectType.Message],
	weight: 100,
	minConfidence: 0,
	expiresAfterMs: 86_400_000,
	evidence: z.object({
		/** Why the content isn't kept, when it isn't. */
		withheld: WithheldReasonSchema.optional(),

		/** The screen of the message's images. */
		images: ImageScreenSchema.optional(),

		/** Whether its alert links every file the message had. */
		linked: z.boolean().optional(),

		/** What made sampling likelier to pick the message. */
		read_for: PickReasonsSchema.optional()
	}),
	content: SignalTextContentSchema
};

/**
 * What the backup image check reports, under its own switch in a server's settings.
 */
export const IMAGE_BACKUP_KINDS: readonly SignalKindDefinition[] = [
	IMAGE_BACKUP_KIND,
	IMAGE_UNCHECKED_KIND
];

/**
 * Content Analysis's own kinds, which every server accepts beside its custom signals.
 */
export const BUILT_IN_CONTENT_KINDS: readonly SignalKindDefinition[] = [
	MODERATION_FALLBACK_KIND,
	FILTER_BYPASS_KIND,
	...IMAGE_BACKUP_KINDS
];
