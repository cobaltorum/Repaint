import { DetectionSubjectType, SignalSource } from "@repaint/database";
import { parseDuration } from "@repaint/utils/duration";
import type { z } from "zod";

import { SignalKindSchema, type SignalKindSettings } from "./Settings.js";

/**
 * What a signal kind is, and how it counts unless a server changes it.
 */
export interface SignalKindDefinition {
	/** The namespaced kind, such as `repaint.content.category`. */
	readonly kind: string;

	/** The only source that may produce it. */
	readonly source: SignalSource;

	/** The only plugin app that may produce it, for a plugin's kind. */
	readonly appId?: string;

	/** The name people see. */
	readonly label: string;

	/** What its signals may be about. */
	readonly subjects: readonly DetectionSubjectType[];

	/** Whether flows receive it unless the server's settings say otherwise. Defaults to true. */
	readonly enabled?: boolean;

	/** What one signal adds to a score. */
	readonly weight: number;

	/** The lowest confidence at which a signal counts. */
	readonly minConfidence: number;

	/** How long a signal counts, in milliseconds. */
	readonly expiresAfterMs: number;

	/**
	 * The shape of the structured details. They hold no member content, because they're shown
	 * without the age gate. Fields the schema doesn't name are dropped.
	 */
	readonly evidence: z.ZodType<Record<string, unknown>>;

	/** The shape of content-bearing evidence, or null when the kind carries none. */
	readonly content: z.ZodType<Record<string, unknown>> | null;
}

/**
 * The kinds a server accepts. Signals of any other kind are rejected, not stored.
 */
export interface SignalKindRegistry {
	/**
	 * Finds a kind.
	 *
	 * @param kind The namespaced kind.
	 * @returns Its definition, or null when the kind is unknown.
	 */
	get(kind: string): SignalKindDefinition | null;
}

/**
 * How a kind counts in one server.
 */
export interface ResolvedSignalKind {
	/** Whether the server's flows receive it. */
	readonly enabled: boolean;

	/** What one signal adds to a score. */
	readonly weight: number;

	/** The lowest confidence at which a signal counts. */
	readonly minConfidence: number;

	/** How long a signal counts, in milliseconds. */
	readonly expiresAfterMs: number;
}

/**
 * Builds a registry from a fixed list of kinds.
 *
 * @param definitions The kinds.
 * @returns The registry.
 * @throws Error When a kind isn't namespaced or appears twice.
 */
export function createSignalKindRegistry(
	definitions: readonly SignalKindDefinition[]
): SignalKindRegistry {
	const kinds = new Map<string, SignalKindDefinition>();

	for (const definition of definitions) {
		if (!SignalKindSchema.safeParse(definition.kind).success)
			throw new Error(`"${definition.kind}" is not a namespaced signal kind.`);
		if (kinds.has(definition.kind))
			throw new Error(`The signal kind "${definition.kind}" is defined twice.`);

		kinds.set(definition.kind, definition);
	}

	return { get: kind => kinds.get(kind) ?? null };
}

/**
 * Applies a server's settings to a kind. The weight always comes from here, never from the
 * producer, so no producer can make its own signals decisive.
 *
 * @param definition The kind.
 * @param settings The server's settings for it, when it has any.
 * @returns How the kind counts in the server.
 */
export function resolveSignalKind(
	definition: SignalKindDefinition,
	settings: SignalKindSettings | undefined
): ResolvedSignalKind {
	// A plugin kind's definition is already the server's own settings for it.
	if (definition.appId !== undefined) settings = undefined;

	const lifetime = settings?.expires_after ? parseDuration(settings.expires_after) : null;

	return {
		enabled: settings?.enabled ?? definition.enabled ?? true,
		weight: settings?.weight ?? definition.weight,
		minConfidence: settings?.min_confidence ?? definition.minConfidence,
		expiresAfterMs: lifetime ?? definition.expiresAfterMs
	};
}
