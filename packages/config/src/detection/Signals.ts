import { DetectionGapReason, DetectionSubjectType, SignalSource } from "@repaint/database";
import { z } from "zod";

import type { CoverageGap } from "./Coverage.js";
import type { ResolvedSignalKind, SignalKindDefinition } from "./Kinds.js";
import { MAX_SIGNAL_LIFETIME_MS } from "./Settings.js";

/**
 * How far ahead of the bot's clock a producer's observation time may be, in milliseconds.
 */
const MAX_CLOCK_SKEW_MS = 5 * 60_000;

/**
 * The largest structured evidence one signal may carry, in bytes of JSON.
 */
const MAX_EVIDENCE_BYTES = 8 * 1_024;

/**
 * The largest content-bearing evidence one signal may carry, in bytes of JSON.
 */
const MAX_CONTENT_BYTES = 32 * 1_024;

/**
 * A Discord ID.
 */
const IdSchema = z.string().regex(/^\d{17,20}$/);

/**
 * Something a signal or case is about.
 */
const SubjectSchema = z.object({
	type: z.enum(DetectionSubjectType),
	id: IdSchema
});

/**
 * The shape of a coverage gap.
 */
export const CoverageGapSchema = z.object({
	input: z.string().regex(/^[a-z0-9_.]{1,64}$/),
	reason: z.enum(DetectionGapReason)
});

/**
 * The fields of a signal that don't depend on its kind.
 */
const SignalShapeSchema = z.object({
	subject: SubjectSchema,
	memberId: IdSchema.nullable().default(null),
	channelId: IdSchema.nullable().default(null),
	related: z.array(SubjectSchema).max(10).default([]),
	confidence: z.number().min(0).max(1),
	fallback: z.boolean().default(false),
	observedAt: z.date().optional(),
	expiresAt: z.date().optional(),
	gaps: z.array(CoverageGapSchema).max(20).default([]),
	idempotencyKey: z.string().min(1).max(200).nullable().default(null),
	kindVersion: z.number().int().min(1).max(10_000).nullable().default(null)
});

/**
 * The shape of a gap reported on its own.
 */
const GapShapeSchema = CoverageGapSchema.extend({
	subject: SubjectSchema,
	memberId: IdSchema.nullable().default(null),
	observedAt: z.date().optional()
});

/**
 * Something about a member, message, channel, or the server.
 */
export type DetectionSubject = z.output<typeof SubjectSchema>;

/**
 * Who sends signals. Repaint's own sub-systems and member reports are named by their source, and a
 * plugin is also named by its app.
 */
export type SignalProducer =
	| { readonly source: Exclude<SignalSource, "Plugin"> }
	| { readonly source: "Plugin"; readonly appId: string };

/**
 * One observation, as a producer sends it. It never says what the signal weighs.
 */
export interface SignalInput {
	/** The namespaced kind. */
	readonly kind: string;

	/** What the signal is about. */
	readonly subject: DetectionSubject;

	/** A message subject's author. Required for messages. */
	readonly memberId?: string | null;

	/** A message subject's channel. Required for messages. */
	readonly channelId?: string | null;

	/** Other subjects the signal points at. */
	readonly related?: readonly DetectionSubject[];

	/** The producer's confidence, from 0 to 1. */
	readonly confidence: number;

	/** Whether a fallback model produced the result. */
	readonly fallback?: boolean;

	/** Structured details that hold no member content. */
	readonly evidence?: unknown;

	/** Content-bearing evidence, such as message text. */
	readonly content?: unknown;

	/** When the producer saw it. Now by default. */
	readonly observedAt?: Date;

	/** When it stops counting. The kind's lifetime after the observation by default. */
	readonly expiresAt?: Date;

	/** The inputs the producer couldn't read while making it. */
	readonly gaps?: readonly CoverageGap[];

	/** A key that stays the same across retries, so a retry never counts twice. */
	readonly idempotencyKey?: string | null;

	/** The version of a plugin's kind the signal was made for. */
	readonly kindVersion?: number | null;
}

/**
 * A signal that passed validation, with every default applied.
 */
export interface ValidSignal {
	/** Where it came from. */
	readonly source: SignalSource;

	/** The producer's stored name, such as "content" or "plugin:123". */
	readonly producer: string;

	/** The plugin's app, for a plugin's signal. */
	readonly pluginAppId: string | null;

	/** Its namespaced kind. */
	readonly kind: string;

	/** What it's about. */
	readonly subject: DetectionSubject;

	/** The member the subject is or belongs to. */
	readonly memberId: string | null;

	/** A message subject's channel. */
	readonly channelId: string | null;

	/** Other subjects it points at. */
	readonly related: readonly DetectionSubject[];

	/** The producer's confidence, from 0 to 1. */
	readonly confidence: number;

	/** Whether a fallback model produced it. */
	readonly fallback: boolean;

	/** Structured details that hold no member content. */
	readonly evidence: Record<string, unknown>;

	/** Content-bearing evidence, when it has any. */
	readonly content: Record<string, unknown> | null;

	/** When the producer saw it. */
	readonly observedAt: Date;

	/** When it stops counting. */
	readonly expiresAt: Date;

	/** The inputs the producer couldn't read. */
	readonly gaps: readonly CoverageGap[];

	/** The producer's retry key. */
	readonly idempotencyKey: string | null;

	/** The version of a plugin's kind the signal was made for. */
	readonly kindVersion: number | null;
}

/**
 * Whether a signal can be stored, and why not when it can't.
 */
export type SignalValidation =
	| { readonly ok: true; readonly signal: ValidSignal }
	| { readonly ok: false; readonly reason: string };

/**
 * A check that couldn't run, reported on its own when it produced no signal.
 */
export interface GapInput extends CoverageGap {
	/** What the check was about. */
	readonly subject: DetectionSubject;

	/** The author of a message subject, so a case about them shows the gap. */
	readonly memberId?: string | null;

	/** When the check ran. Now by default. */
	readonly observedAt?: Date;
}

/**
 * A gap that passed validation.
 */
export interface ValidGap extends CoverageGap {
	/** What the check was about. */
	readonly subject: DetectionSubject;

	/** The member the subject is or belongs to. */
	readonly memberId: string | null;

	/** When the check ran. */
	readonly observedAt: Date;
}

/**
 * Checks a gap reported on its own and applies the defaults.
 *
 * @param guildId The server.
 * @param input The gap.
 * @param now The current time.
 * @returns The valid gap, or null when it's malformed or about another server.
 */
export function validateGap(guildId: string, input: GapInput, now: Date): ValidGap | null {
	const shape = GapShapeSchema.safeParse(input);

	if (!shape.success) return null;

	const { subject, reason } = shape.data;

	if (subject.type === DetectionSubjectType.Server && subject.id !== guildId) return null;

	return {
		input: shape.data.input,
		reason,
		subject,
		memberId: subject.type === DetectionSubjectType.Member ? subject.id : shape.data.memberId,
		observedAt: shape.data.observedAt ?? now
	};
}

/**
 * Names a producer for storage. Retry keys are unique within one producer.
 *
 * @param producer The producer.
 * @returns The name, such as "content" or "plugin:123".
 */
export function producerName(producer: SignalProducer): string {
	return producer.source === "Plugin"
		? `plugin:${producer.appId}`
		: producer.source.toLowerCase();
}

/**
 * Checks a signal against its kind and applies the defaults.
 *
 * @param data The server, the producer, the signal, its kind, and the current time.
 * @returns The valid signal, or why it's rejected.
 */
export function validateSignal(data: {
	readonly guildId: string;
	readonly producer: SignalProducer;
	readonly input: SignalInput;
	readonly definition: SignalKindDefinition | null;
	readonly resolved: ResolvedSignalKind | null;
	readonly now: Date;
}): SignalValidation {
	const { guildId, producer, input, definition, resolved, now } = data;

	if (!definition || !resolved) return reject("The signal kind is unknown.");
	if (
		definition.source !== producer.source ||
		(producer.source === "Plugin" && definition.appId !== producer.appId)
	)
		return reject("This producer can't send this signal kind.");

	const shape = SignalShapeSchema.safeParse(input);

	if (!shape.success) {
		const issue = shape.error.issues[0];

		return reject(`Invalid ${issue?.path.join(".") || "signal"}.`);
	}

	const {
		subject,
		channelId,
		related,
		confidence,
		fallback,
		gaps,
		idempotencyKey,
		kindVersion
	} = shape.data;
	let { memberId } = shape.data;

	if (!definition.subjects.includes(subject.type))
		return reject("This signal kind can't be about that subject.");
	// A server subject can only be the server the signal is sent to.
	if (subject.type === DetectionSubjectType.Server && subject.id !== guildId)
		return reject("A server signal must be about this server.");
	if (subject.type === DetectionSubjectType.Member) {
		if (memberId !== null && memberId !== subject.id)
			return reject("A member signal can't name a second member.");

		memberId = subject.id;
	}
	if (subject.type === DetectionSubjectType.Message && (!memberId || !channelId))
		return reject("A message signal needs the message's author and channel.");

	const observedAt = shape.data.observedAt ?? now;

	if (observedAt.getTime() > now.getTime() + MAX_CLOCK_SKEW_MS)
		return reject("The observation time is in the future.");

	const latest = observedAt.getTime() + MAX_SIGNAL_LIFETIME_MS;
	const expiresAt = new Date(
		Math.min(
			latest,
			shape.data.expiresAt?.getTime() ?? observedAt.getTime() + resolved.expiresAfterMs
		)
	);

	if (expiresAt <= observedAt) return reject("The signal expires before it was observed.");
	// It would take storage and never count. A plugin is told; Repaint's own producers aren't late.
	if (producer.source === "Plugin" && expiresAt <= now)
		return reject("The signal has already expired.");

	const evidence = definition.evidence.safeParse(input.evidence ?? {});

	if (!evidence.success) return reject("The evidence doesn't match the signal kind.");
	if (jsonBytes(evidence.data) > MAX_EVIDENCE_BYTES) return reject("The evidence is too large.");

	let content: Record<string, unknown> | null = null;

	if (input.content !== undefined && input.content !== null) {
		const parsed = definition.content?.safeParse(input.content);

		if (!parsed?.success) return reject("The content doesn't match the signal kind.");
		if (jsonBytes(parsed.data) > MAX_CONTENT_BYTES)
			return reject("The content is too large.");

		content = parsed.data;
	}

	return {
		ok: true,
		signal: {
			source: producer.source,
			producer: producerName(producer),
			pluginAppId: producer.source === "Plugin" ? producer.appId : null,
			kind: definition.kind,
			subject,
			memberId,
			channelId,
			related,
			confidence,
			fallback,
			evidence: evidence.data,
			content,
			observedAt,
			expiresAt,
			gaps,
			idempotencyKey,
			kindVersion
		}
	};
}

/**
 * Measures a value as stored JSON.
 *
 * @param value The value.
 * @returns Its size in bytes.
 */
export function jsonBytes(value: unknown): number {
	return new TextEncoder().encode(JSON.stringify(value)).byteLength;
}

/**
 * Builds a rejection.
 *
 * @param reason Why the signal is rejected, without any of its content.
 * @returns The rejection.
 */
function reject(reason: string): SignalValidation {
	return { ok: false, reason };
}
