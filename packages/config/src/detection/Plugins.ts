import { DetectionSubjectType, SignalSource } from "@repaint/database";
import { parseDuration } from "@repaint/utils/duration";
import { z } from "zod";

import { createSignalKindRegistry, type SignalKindDefinition } from "./Kinds.js";
import {
	PluginAppIdSchema,
	PluginKindNameSchema,
	SignalKindSchema,
	SignalLifetimeSchema,
	type DetectionConfig
} from "./Settings.js";

/**
 * The most kinds one manifest declares.
 */
export const MAX_MANIFEST_KINDS = 30;

/**
 * The largest manifest, in bytes.
 */
export const MAX_MANIFEST_BYTES = 16 * 1_024;

/**
 * The most fields one kind declares.
 */
export const MAX_EVIDENCE_FIELDS = 10;

/**
 * The longest text field's value.
 */
export const MAX_EVIDENCE_TEXT = 100;

/**
 * A plugin kind's lifetime when its settings give none, in milliseconds.
 */
const DEFAULT_PLUGIN_LIFETIME_MS = 14 * 86_400_000;

/**
 * A field's name.
 */
const FieldNameSchema = z.string().regex(/^[a-z][a-z0-9_]{0,31}$/);

/**
 * Plain printed text an app declares, up to a length.
 *
 * @param maximum The longest it may be.
 * @returns The schema.
 */
function plainText(maximum: number) {
	return z
		.string()
		.trim()
		.max(maximum)
		.refine(value => !/\p{C}/u.test(value), "Use plain printed text.");
}

/**
 * A field a plugin kind's evidence holds.
 */
export const PluginFieldSchema = z
	.strictObject({
		/** The field's name. */
		name: FieldNameSchema,

		/** What it holds. */
		type: z.enum(["text", "integer", "number", "boolean"]),

		/** The only values a text field may take. Without them it's free text. */
		values: z
			.array(plainText(50).pipe(z.string().min(1)))
			.min(1)
			.max(20)
			.optional(),

		/** Whether a signal may leave it out. */
		optional: z.boolean().default(false)
	})
	.refine(field => !field.values || field.type === "text", "Only text takes a list of values.");

/**
 * A field a plugin kind's evidence holds.
 */
export type PluginField = z.output<typeof PluginFieldSchema>;

/**
 * A kind an app declares in its manifest.
 */
export const PluginKindDeclarationSchema = z.strictObject({
	/** The kind: the app's ID, a dot, and a name. */
	kind: SignalKindSchema,

	/** Its version, raised whenever its fields change. */
	version: z.number().int().min(1).max(10_000),

	/** Its name. */
	label: plainText(60).pipe(z.string().min(1)),

	/** What it means. */
	description: plainText(200).default(""),

	/** The line moderators see, naming fields in braces, such as "Joined {count} raids". */
	display: plainText(200).default(""),

	/** Its evidence's fields. */
	fields: z
		.array(PluginFieldSchema)
		.max(MAX_EVIDENCE_FIELDS)
		.refine(
			fields => new Set(fields.map(field => field.name)).size === fields.length,
			"Give every field its own name."
		)
		.default([]),

	/** The weight it suggests. */
	weight: z.number().int().min(0).max(1_000).default(0),

	/** The lifetime it suggests. */
	expires_after: SignalLifetimeSchema.default("14d")
});

/**
 * A kind an app declares in its manifest.
 */
export type PluginKindDeclaration = z.output<typeof PluginKindDeclarationSchema>;

/**
 * Builds the manifest schema for one app.
 *
 * @param appId The app.
 * @returns The schema.
 */
export function pluginManifestSchema(appId: string) {
	return z
		.strictObject({
			kinds: z.array(PluginKindDeclarationSchema).min(1).max(MAX_MANIFEST_KINDS)
		})
		.superRefine((manifest, context) => {
			const seen = new Set<string>();

			for (const [index, declared] of manifest.kinds.entries()) {
				const at = (message: string, key: string) =>
					context.addIssue({ code: "custom", message, path: ["kinds", index, key] });

				if (!isKindOf(appId, declared.kind))
					at(`Name the kind ${appId}. followed by one word.`, "kind");
				if (seen.has(declared.kind)) at("Declare each kind once.", "kind");

				seen.add(declared.kind);

				const fields = new Set(declared.fields.map(field => field.name));

				if (displayFields(declared.display).some(name => !fields.has(name)))
					at("Every {field} must name a declared field.", "display");
			}

			if (new TextEncoder().encode(JSON.stringify(manifest)).length > MAX_MANIFEST_BYTES)
				context.addIssue({
					code: "custom",
					message: "The manifest is too large.",
					path: ["kinds"]
				});
		});
}

/**
 * An app's manifest.
 */
export type PluginManifest = z.output<ReturnType<typeof pluginManifestSchema>>;

/**
 * Checks whether a kind belongs to an app.
 *
 * @param appId The app.
 * @param kind The kind.
 * @returns Whether it does.
 */
export function isKindOf(appId: string, kind: string): boolean {
	return (
		PluginAppIdSchema.safeParse(appId).success &&
		kind.startsWith(`${appId}.`) &&
		PluginKindNameSchema.safeParse(kind.slice(appId.length + 1)).success
	);
}

/**
 * Checks whether a field holds free text, which is kept as content rather than evidence.
 *
 * @param field The field.
 * @returns Whether it does.
 */
export function isUnscreenedField(field: Pick<PluginField, "type" | "values">): boolean {
	return field.type === "text" && !field.values;
}

/**
 * Builds the schema of a kind's evidence from its fields.
 *
 * @param fields The fields.
 * @returns The schema.
 */
export function pluginEvidenceSchema(
	fields: readonly PluginField[]
): z.ZodType<Record<string, unknown>> {
	const shape: Record<string, z.ZodType> = {};

	for (const field of fields) {
		const value = fieldSchema(field);

		shape[field.name] = field.optional ? value.optional() : value;
	}

	return z.object(shape);
}

/**
 * Writes the line moderators see for a plugin's signal. Free text shows only where the viewer may
 * see flagged content.
 *
 * @param declared The kind's label, display line, and fields.
 * @param evidence The signal's fields.
 * @param showsUnscreened Whether free text is shown.
 * @returns The line.
 */
export function pluginSignalLine(
	declared: Pick<PluginKindDeclaration, "label" | "display" | "fields">,
	evidence: Readonly<Record<string, unknown>>,
	showsUnscreened: boolean
): string {
	if (!declared.display) return declared.label;

	return declared.display.replace(/\{([^{}]*)\}/g, (_, name: string) => {
		const field = declared.fields.find(entry => entry.name === name);
		const value = field ? evidence[name] : undefined;

		if (!field) return "?";
		if (isUnscreenedField(field) && !showsUnscreened) return "[hidden]";
		if (value === undefined || value === null) return "?";

		return String(value).replace(/\p{C}/gu, " ");
	});
}

/**
 * How a plugin signal's fields are stored, as evidence or content.
 */
const StoredFieldsSchema = z.strictObject({
	fields: z
		.record(
			FieldNameSchema,
			z.union([z.string().max(MAX_EVIDENCE_TEXT), z.number(), z.boolean()])
		)
		.refine(fields => Object.keys(fields).length <= MAX_EVIDENCE_FIELDS)
		.default({})
});

/**
 * How a plugin signal's fields are stored.
 */
export type PluginEvidence = z.output<typeof StoredFieldsSchema>;

/**
 * Splits a signal's fields: free text is kept as content, which is shown and cleaned up as
 * flagged text is, and the rest as evidence.
 *
 * @param declared The kind's fields.
 * @param fields The signal's fields.
 * @returns The evidence, and the content where there's free text.
 */
export function storedPluginFields(
	declared: readonly PluginField[],
	fields: Readonly<Record<string, unknown>>
): {
	evidence: { fields: Record<string, unknown> };
	content: { fields: Record<string, unknown> } | null;
} {
	const free = new Set(declared.filter(isUnscreenedField).map(field => field.name));
	const entries = Object.entries(fields);
	const text = entries.filter(([name]) => free.has(name));

	return {
		evidence: { fields: Object.fromEntries(entries.filter(([name]) => !free.has(name))) },
		content: text.length ? { fields: Object.fromEntries(text) } : null
	};
}

/**
 * Reads the fields from a plugin signal's stored evidence or content.
 *
 * @param stored The evidence or content.
 * @returns The fields, or none.
 */
export function pluginEvidenceFields(stored: unknown): Readonly<Record<string, unknown>> {
	const fields: unknown =
		typeof stored === "object" && stored !== null ? Reflect.get(stored, "fields") : undefined;

	return typeof fields === "object" && fields !== null ? { ...fields } : {};
}

/**
 * Lists a server's plugin apps within its tier's limit.
 *
 * @param config The server's detection settings.
 * @param appLimit The tier's plugin app limit.
 * @returns The apps that aren't paused.
 */
export function activePluginApps(
	config: Partial<Pick<DetectionConfig, "plugins">>,
	appLimit: number
): DetectionConfig["plugins"]["apps"] {
	return config.plugins?.apps.slice(0, appLimit) ?? [];
}

/**
 * Builds the kinds a server's plugin apps send that it turned on, each counting as the server set.
 *
 * @param config The server's detection settings.
 * @param appLimit The tier's plugin app limit.
 * @returns The kinds.
 */
export function pluginSignalKinds(
	config: Partial<Pick<DetectionConfig, "plugins">>,
	appLimit: number
) {
	return createSignalKindRegistry(
		activePluginApps(config, appLimit).flatMap(app =>
			app.kinds.map((kind): SignalKindDefinition => ({
				kind: kind.kind,
				source: SignalSource.Plugin,
				appId: app.id,
				label: kind.label,
				subjects: [DetectionSubjectType.Member],
				weight: kind.weight,
				minConfidence: kind.min_confidence,
				expiresAfterMs: parseDuration(kind.expires_after) ?? DEFAULT_PLUGIN_LIFETIME_MS,
				evidence: StoredFieldsSchema,
				content: StoredFieldsSchema
			}))
		)
	);
}

/**
 * Builds one field's schema.
 *
 * @param field The field.
 * @returns The schema.
 */
function fieldSchema(field: PluginField): z.ZodType {
	switch (field.type) {
		case "boolean":
			return z.boolean();
		case "integer":
			return z.number().int().min(Number.MIN_SAFE_INTEGER).max(Number.MAX_SAFE_INTEGER);
		case "number":
			return z.number();
		case "text": {
			const values = field.values;

			return values
				? z
						.string()
						.refine(
							value => values.includes(value),
							"Use one of the kind's values."
						)
				: z.string().max(MAX_EVIDENCE_TEXT);
		}
	}
}

/**
 * Lists the fields a display line names.
 *
 * @param display The line.
 * @returns The fields' names.
 */
function displayFields(display: string): string[] {
	return [...display.matchAll(/\{([^{}]*)\}/g)].map(match => match[1] ?? "");
}
