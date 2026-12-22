import { GuildConfigSchema, UserConfigSchema } from "@repaint/config";
import { z } from "zod";

import type { ConfigCheck, ConfigPath, ConfigPaths, FieldInfo } from "@/lib/Query";

/** The JSON columns that hold a config, keyed "Table.column", and the schema each follows. */
const CONFIG_SCHEMAS: Readonly<Record<string, z.ZodType>> = {
	"Config.data": GuildConfigSchema,
	"UserConfig.data": UserConfigSchema
};

let cached: ConfigPaths | null = null;

/**
 * Lists every path inside each config column, from its config's schema. Worked out once.
 *
 * @returns The paths, by column.
 */
export function configPaths(): ConfigPaths {
	cached ??= Object.fromEntries(
		Object.entries(CONFIG_SCHEMAS).map(([key, schema]) => {
			const json = z.toJSONSchema(schema, {
				io: "input",
				unrepresentable: "any"
			}) as JsonSchema;
			const paths: ConfigPath[] = [];

			walk(json, [], json.$defs ?? {}, paths, 0);

			return [key, paths];
		})
	);

	return cached;
}

/**
 * Checks a config column's new value against its config's schema.
 */
export const checkConfig: ConfigCheck = (table, column, value) => {
	const parsed = CONFIG_SCHEMAS[`${table}.${column}`]?.safeParse(value);

	if (!parsed || parsed.success) return null;

	const issue = parsed.error.issues[0];

	return `${column} doesn't follow the config's schema: ${issue?.path.join(".") || "the whole config"}: ${issue?.message}`;
};

interface JsonSchema {
	readonly type?: string | readonly string[];
	readonly enum?: readonly unknown[];
	readonly const?: unknown;
	readonly properties?: Readonly<Record<string, JsonSchema>>;
	readonly anyOf?: readonly JsonSchema[];
	readonly oneOf?: readonly JsonSchema[];
	readonly $ref?: string;
	readonly $defs?: Readonly<Record<string, JsonSchema>>;
	readonly description?: string;
}

/**
 * Collects the paths under one part of a config's JSON Schema.
 *
 * @param node The part.
 * @param path Where it is.
 * @param defs The schema's shared definitions.
 * @param into Where to collect them.
 * @param depth How many references were followed to get here.
 */
function walk(
	node: JsonSchema,
	path: string[],
	defs: Readonly<Record<string, JsonSchema>>,
	into: ConfigPath[],
	depth: number
): void {
	if (node.$ref) {
		const target = defs[node.$ref.split("/").at(-1) ?? ""];

		if (target && depth < 6) walk(target, path, defs, into, depth + 1);

		return;
	}

	const branches = (node.anyOf ?? node.oneOf ?? []).filter(branch => branch.type !== "null");
	const isNullable = Boolean((node.anyOf ?? node.oneOf)?.some(branch => branch.type === "null"));

	if (branches.length === 1) {
		walk({ ...branches[0], description: node.description }, path, defs, into, depth);

		return;
	}

	const info = describe(node, branches.length > 1);

	if (path.length)
		into.push({
			path,
			...info,
			isNullable,
			...(node.description ? { doc: node.description } : {})
		});

	for (const [name, child] of Object.entries(node.properties ?? {}))
		walk(child, [...path, name], defs, into, depth);
}

/**
 * Works out what one part of a config holds.
 *
 * @param node The part.
 * @param isUnion Whether it's one of several shapes.
 * @returns What it holds.
 */
function describe(node: JsonSchema, isUnion: boolean): Omit<FieldInfo, "isNullable"> {
	const type = Array.isArray(node.type) ? undefined : node.type;

	if (isUnion) return { kind: "json", isList: false };

	if (node.enum?.every(value => typeof value === "string"))
		return { kind: "enum", isList: false, values: node.enum as string[] };

	if (type === "string") return { kind: "text", isList: false };
	if (type === "integer" || type === "number") return { kind: "float", isList: false };
	if (type === "boolean") return { kind: "bool", isList: false };

	return { kind: "json", isList: false };
}
