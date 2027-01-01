import { writeFile } from "node:fs/promises";
import { join } from "node:path";

import { generatorHandler } from "@prisma/generator-helper";
import { format, resolveConfig } from "prettier";

/**
 * A Prisma generator that writes src/Catalog.ts: every table, its key and its columns' kinds,
 * for tools that build queries at runtime, such as the dev panel's query builder. Kysely's DB
 * type exists only at compile time; the catalog is checked against it, so the two can't drift.
 */
generatorHandler({
	onManifest: () => ({ prettyName: "Catalog", defaultOutput: "../src" }),
	async onGenerate(options) {
		const output = options.generator.output?.value;

		if (!output) throw new Error("The catalog generator needs an output.");

		const { models, enums } = options.dmmf.datamodel;
		const enumValues = Object.fromEntries(
			enums.map(entry => [entry.name, entry.values.map(value => value.name)])
		);
		const tables = Object.fromEntries(
			models.map(model => {
				const columns = model.fields.filter(field => field.kind !== "object");
				const key =
					model.primaryKey?.fields ??
					columns.filter(field => field.isId).map(field => field.name);

				return [
					model.name,
					{
						...(model.documentation ? { doc: model.documentation } : {}),
						key,
						columns: Object.fromEntries(
							columns.map(field => [
								field.name,
								{
									kind: kindOf(field.kind, field.type),
									...(field.kind === "enum"
										? { enumName: field.type }
										: {}),
									isList: field.isList,
									isNullable: !field.isRequired,
									hasDefault:
										field.hasDefaultValue ||
										Boolean(field.isUpdatedAt),
									...(field.documentation
										? { doc: field.documentation }
										: {})
								}
							])
						)
					}
				];
			})
		);

		const file = join(output, "Catalog.ts");
		const prettierOptions = await resolveConfig(file);

		await writeFile(
			file,
			await format(render(enumValues, tables), { ...prettierOptions, filepath: file })
		);
	}
});

/**
 * Maps a Prisma field to the kind of value the catalog says it holds.
 *
 * @param kind The field's kind.
 * @param type Its Prisma type.
 * @returns The catalog kind.
 */
function kindOf(kind: string, type: string): string {
	if (kind === "enum") return "enum";

	const kinds: Record<string, string> = {
		String: "text",
		Int: "int",
		BigInt: "bigint",
		Float: "float",
		Decimal: "float",
		Boolean: "bool",
		DateTime: "timestamp",
		Json: "json",
		Bytes: "bytes"
	};
	const mapped = kinds[type];

	if (!mapped) throw new Error(`The catalog doesn't know the Prisma type ${type}.`);

	return mapped;
}

/**
 * Writes the catalog's source.
 *
 * @param enums Each enum's values.
 * @param tables Each table.
 * @returns The file.
 */
function render(enums: object, tables: object): string {
	return `// Written by scripts/Catalog.ts when Prisma generates. Don't edit it by hand.
import type { DB } from "./Schema.js";

/** The kind of value a column holds. */
export type CatalogKind = "text" | "int" | "bigint" | "float" | "bool" | "timestamp" | "enum" | "json" | "bytes";

/** One column of a table. */
export type CatalogColumn = {
	readonly kind: CatalogKind;
	/** The enum's name, for enum columns. */
	readonly enumName?: keyof typeof CatalogEnums;
	readonly isList: boolean;
	readonly isNullable: boolean;
	readonly hasDefault: boolean;
	readonly doc?: string;
};

/** One table. */
export type CatalogTable = {
	readonly doc?: string;
	/** The primary key's columns. */
	readonly key: readonly string[];
	readonly columns: { readonly [column: string]: CatalogColumn };
};

/** Every enum's values. */
export const CatalogEnums = ${JSON.stringify(enums, null, "\t")} as const satisfies Record<string, readonly string[]>;

// Names every table and column Kysely knows, no more and no fewer.
type Checked = {
	readonly [Table in keyof DB]: Omit<CatalogTable, "columns"> & {
		readonly columns: { readonly [Column in keyof DB[Table]]-?: CatalogColumn };
	};
};

/** Every table, its key and its columns. */
export const Catalog = ${JSON.stringify(tables, null, "\t")} as const satisfies Checked;

export type CatalogTableName = keyof typeof Catalog;
`;
}
