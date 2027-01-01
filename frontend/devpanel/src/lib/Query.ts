import {
	Catalog,
	CatalogEnums,
	type CatalogColumn,
	type CatalogTable,
	type CatalogTableName
} from "@repaint/database/catalog";
import {
	DummyDriver,
	Kysely,
	PostgresAdapter,
	PostgresIntrospector,
	PostgresQueryCompiler,
	sql,
	type CompiledQuery,
	type RawBuilder
} from "kysely";
import { z } from "zod";

/*
 * The query builder's queries and edits: their shape, what each kind of value allows, the checks
 * against the schema catalog, and the SQL they compile to. The browser and the server share it, so
 * the SQL shown before running is the SQL that runs, and the server checks everything again.
 */

/** The most rows a builder query returns. */
export const MAX_LIMIT = 500;

/** What a field holds, from the catalog or, inside a config, from its schema. */
export type FieldKind =
	"text" | "int" | "bigint" | "float" | "bool" | "timestamp" | "enum" | "json" | "bytes";

/** A column, or a path inside a JSON column. */
export interface Field {
	readonly column: string;
	readonly path?: string[];
}

/** What a field is, once checked against the catalog. */
export interface FieldInfo {
	readonly kind: FieldKind;
	readonly isList: boolean;
	readonly isNullable: boolean;
	/** The values an enum allows. */
	readonly values?: readonly string[];
	readonly doc?: string;
}

export const OPERATORS = {
	eq: { label: "is", value: "single" },
	ne: { label: "is not", value: "single" },
	lt: { label: "less than", value: "single" },
	lte: { label: "at most", value: "single" },
	gt: { label: "more than", value: "single" },
	gte: { label: "at least", value: "single" },
	contains: { label: "contains", value: "single" },
	startsWith: { label: "starts with", value: "single" },
	before: { label: "before", value: "single" },
	after: { label: "after", value: "single" },
	within: { label: "within the last", value: "duration" },
	olderThan: { label: "older than", value: "duration" },
	in: { label: "is any of", value: "many" },
	notIn: { label: "is none of", value: "many" },
	has: { label: "has", value: "single" },
	isTrue: { label: "is true", value: "none" },
	isFalse: { label: "is false", value: "none" },
	isNull: { label: "is empty", value: "none" },
	notNull: { label: "is set", value: "none" }
} as const satisfies Record<
	string,
	{ label: string; value: "single" | "many" | "duration" | "none" }
>;

export type Operator = keyof typeof OPERATORS;

export const DURATION_UNITS = ["minutes", "hours", "days"] as const;

const Duration = z.object({
	amount: z.number().int().min(1).max(100_000),
	unit: z.enum(DURATION_UNITS)
});

/** A JSON path segment: a key or an array index. */
const Segment = z.string().regex(/^[\w-]{1,64}$/, "That isn't a valid JSON key.");

const FieldSchema = z.object({
	column: z.string().max(64),
	path: z.array(Segment).min(1).max(12).optional()
});

export const BuilderQuerySchema = z.object({
	table: z.string().max(64),
	where: z
		.array(
			FieldSchema.extend({
				op: z.enum(Object.keys(OPERATORS) as [Operator, ...Operator[]]),
				value: z.unknown().optional()
			})
		)
		.max(20),
	columns: z.array(FieldSchema).max(60),
	order: z
		.array(z.object({ column: z.string().max(64), direction: z.enum(["asc", "desc"]) }))
		.max(4),
	limit: z.number().int().min(1).max(MAX_LIMIT)
});

export type BuilderQuery = z.infer<typeof BuilderQuerySchema>;
export type Condition = BuilderQuery["where"][number];

/** One row's changes: its key, and each changed column's new value. */
export const RowEditSchema = z.object({
	table: z.string().max(64),
	key: z.record(z.string().max(64), z.unknown()),
	set: z.record(z.string().max(64), z.unknown())
});

export type RowEdit = z.infer<typeof RowEditSchema>;

/**
 * Checks a table's name.
 *
 * @param table The name.
 * @returns Whether the catalog has it.
 */
export function isTable(table: string): table is CatalogTableName {
	return Object.hasOwn(Catalog, table);
}

/**
 * Gets a table's entry in the catalog.
 *
 * @param table The table.
 * @returns Its entry.
 */
export function tableOf(table: CatalogTableName): CatalogTable {
	return Catalog[table];
}

/**
 * Gets a table's columns.
 *
 * @param table The table.
 * @returns Its columns, by name.
 */
export function columnsOf(table: CatalogTableName): Readonly<Record<string, CatalogColumn>> {
	return Catalog[table].columns;
}

/**
 * Gets a table's primary key.
 *
 * @param table The table.
 * @returns The key's columns.
 */
export function keyOf(table: CatalogTableName): readonly string[] {
	return Catalog[table].key;
}

/** A path inside a config, and what it holds. */
export interface ConfigPath extends FieldInfo {
	readonly path: string[];
}

/**
 * Every config column's paths, keyed "Table.column", such as "Config.data". The server works them
 * out from the config schemas, which can't load in the browser, and the page gets them with it.
 */
export type ConfigPaths = Readonly<Record<string, readonly ConfigPath[]>>;

/** No config paths, for edits, which never touch a path. */
const NO_PATHS: ConfigPaths = {};

/** Checks a config column's new value against its config's schema. Only the server can. */
export type ConfigCheck = (table: string, column: string, value: unknown) => string | null;

/**
 * Checks a field against the catalog, and works out what it holds.
 *
 * @param table The table.
 * @param field The field.
 * @param paths The config paths.
 * @returns What it holds, or a problem.
 */
export function fieldInfo(
	table: CatalogTableName,
	field: Field,
	paths: ConfigPaths
): FieldInfo | string {
	const column = columnsOf(table)[field.column];

	if (!column) return `${table} has no column ${field.column}.`;

	const base: FieldInfo = {
		kind: column.kind,
		isList: column.isList,
		isNullable: column.isNullable,
		...(column.enumName ? { values: CatalogEnums[column.enumName] } : {}),
		...(column.doc ? { doc: column.doc } : {})
	};

	if (!field.path) return base;
	if (column.kind !== "json") return `${field.column} isn't JSON, so it has no paths.`;

	const known = paths[`${table}.${field.column}`]?.find(
		entry => entry.path.join(".") === field.path?.join(".")
	);

	// A path the schema doesn't name, such as a key in a dictionary, compares as text.
	return known
		? { ...known, isNullable: true }
		: { kind: "text", isList: false, isNullable: true };
}

/**
 * Lists the operators a field allows.
 *
 * @param info The field.
 * @param hasPath Whether it's a path inside JSON, which may be missing.
 * @returns The operators.
 */
export function operatorsFor(info: FieldInfo, hasPath = false): readonly Operator[] {
	const empty: Operator[] = info.isNullable || hasPath ? ["isNull", "notNull"] : [];

	if (info.isList) return ["has", ...empty];

	switch (info.kind) {
		case "text":
			return ["eq", "ne", "contains", "startsWith", ...empty];
		case "int":
		case "bigint":
		case "float":
			return ["eq", "ne", "lt", "lte", "gt", "gte", ...empty];
		case "timestamp":
			return ["within", "olderThan", "before", "after", ...empty];
		case "enum":
			return ["in", "notIn", ...empty];
		case "bool":
			return ["isTrue", "isFalse", ...empty];
		default:
			return empty;
	}
}

/**
 * Makes the schema a single value of a kind must follow.
 *
 * @param info The field.
 * @returns The schema.
 */
export function valueSchema(info: FieldInfo): z.ZodType {
	switch (info.kind) {
		case "text":
			return z.string().max(10_000);
		case "int":
			return z.number().int().min(-2_147_483_648).max(2_147_483_647);
		case "bigint":
			return z.string().regex(/^-?\d{1,19}$/, "That isn't a whole number.");
		case "float":
			return z.number().finite();
		case "bool":
			return z.boolean();
		case "timestamp":
			return z.iso.datetime({ offset: true });
		case "enum":
			return z.enum((info.values ?? []) as [string, ...string[]]);
		default:
			return z.never();
	}
}

/**
 * Checks a builder query against the catalog.
 *
 * @param query The query.
 * @param paths The config paths.
 * @returns The problems, if any.
 */
export function checkQuery(query: BuilderQuery, paths: ConfigPaths): readonly string[] {
	if (!isTable(query.table)) return [`There's no table ${query.table}.`];

	const table = query.table;
	const problems: string[] = [];

	for (const condition of query.where) {
		const info = fieldInfo(table, condition, paths);

		if (typeof info === "string") {
			problems.push(info);
			continue;
		}

		const name = fieldLabel(condition);

		if (!operatorsFor(info, Boolean(condition.path)).includes(condition.op)) {
			problems.push(`${name} can't use "${OPERATORS[condition.op].label}".`);
			continue;
		}

		const expects = OPERATORS[condition.op].value;
		const parsed =
			expects === "none"
				? z.undefined().safeParse(condition.value)
				: expects === "duration"
					? Duration.safeParse(condition.value)
					: expects === "many"
						? z
								.array(valueSchema(info))
								.min(1)
								.max(100)
								.safeParse(condition.value)
						: valueSchema(info).safeParse(condition.value);

		if (!parsed.success) problems.push(`${name} needs a valid value.`);
	}

	const labels = new Set<string>();

	for (const field of query.columns) {
		const info = fieldInfo(table, field, paths);

		if (typeof info === "string") problems.push(info);

		const label = fieldLabel(field);

		if (labels.has(label)) problems.push(`${label} is shown twice.`);

		labels.add(label);
	}

	for (const entry of query.order)
		if (!columnsOf(table)[entry.column])
			problems.push(`${table} has no column ${entry.column}.`);

	return problems;
}

/**
 * Names a field, as its result column is named.
 *
 * @param field The field.
 * @returns Its name, such as "data.automod.enabled".
 */
export function fieldLabel(field: Field): string {
	return field.path ? `${field.column}.${field.path.join(".")}` : field.column;
}

/** Postgres types for parameters, by kind. */
const CASTS: Partial<Record<FieldKind, string>> = {
	text: "text",
	int: "int4",
	bigint: "int8",
	float: "float8",
	bool: "boolean",
	timestamp: "timestamptz"
};

/**
 * Writes a value as a typed parameter.
 *
 * @param value The value.
 * @param info What it is.
 * @returns The parameter.
 */
function param(value: unknown, info: FieldInfo): RawBuilder<unknown> {
	if (info.kind === "enum") return sql`${value}::${sql.id(enumNameOf(info))}`;

	const cast = CASTS[info.kind];

	return cast ? sql`${value}::${sql.raw(cast)}` : sql`${value}`;
}

/**
 * Writes the SQL that reads a field.
 *
 * @param field The field.
 * @param asText For paths, whether to read the value as text rather than JSON.
 * @returns The expression.
 */
function read(field: Field, asText: boolean): RawBuilder<unknown> {
	const column = sql.id(field.column);

	if (!field.path) return sql`${column}`;

	const path = sql.lit(`{${field.path.join(",")}}`);

	return asText ? sql`(${column} #>> ${path})` : sql`(${column} #> ${path})`;
}

const UNIT_INTERVALS: Record<(typeof DURATION_UNITS)[number], string> = {
	minutes: "1 minute",
	hours: "1 hour",
	days: "1 day"
};

/**
 * Writes the SQL for one condition. The condition must have passed checkQuery.
 *
 * @param info What the field holds.
 * @param condition The condition.
 * @returns The expression.
 */
function where(info: FieldInfo, condition: Condition): RawBuilder<boolean> {
	const isPath = Boolean(condition.path);
	const value = condition.value;

	// Inside JSON, numbers and booleans compare as JSON, so one odd value can't fail the query.
	const field = read(condition, !isPath || !["float", "bool"].includes(info.kind));
	const typed = (): RawBuilder<unknown> =>
		isPath && info.kind === "float" ? sql`to_jsonb(${value}::float8)` : param(value, info);

	switch (condition.op) {
		case "eq":
			return sql`${field} = ${typed()}`;
		case "ne":
			return sql`${field} IS DISTINCT FROM ${typed()}`;
		case "lt":
		case "before":
			return sql`${field} < ${typed()}`;
		case "lte":
			return sql`${field} <= ${typed()}`;
		case "gt":
		case "after":
			return sql`${field} > ${typed()}`;
		case "gte":
			return sql`${field} >= ${typed()}`;
		case "contains":
			return sql`${field} ILIKE '%' || ${escapeLike(value as string)} || '%'`;
		case "startsWith":
			return sql`${field} ILIKE ${escapeLike(value as string)} || '%'`;
		case "within":
		case "olderThan": {
			const { amount, unit } = value as z.infer<typeof Duration>;
			const since = sql`now() - ${amount}::int4 * interval ${sql.lit(UNIT_INTERVALS[unit])}`;

			return condition.op === "within"
				? sql`${field} >= ${since}`
				: sql`${field} < ${since}`;
		}
		case "in":
		case "notIn": {
			const list = sql.join((value as string[]).map(entry => sql`${entry}`));
			const text = isPath ? field : sql`${field}::text`;

			return condition.op === "in"
				? sql`${text} IN (${list})`
				: sql`(${text} IS NULL OR ${text} NOT IN (${list}))`;
		}
		case "has":
			return sql`${param(value, info)} = ANY(${field})`;
		case "isTrue":
			return isPath ? sql`${field} = 'true'::jsonb` : sql`${field} IS TRUE`;
		case "isFalse":
			return isPath ? sql`${field} = 'false'::jsonb` : sql`${field} IS FALSE`;
		case "isNull":
			return isPath
				? sql`(${field} IS NULL OR ${field} = 'null'::jsonb)`
				: sql`${field} IS NULL`;
		case "notNull":
			return isPath
				? sql`(${field} IS NOT NULL AND ${field} <> 'null'::jsonb)`
				: sql`${field} IS NOT NULL`;
	}
}

/**
 * Escapes the wildcards in text for ILIKE.
 *
 * @param text The text.
 * @returns The escaped text.
 */
function escapeLike(text: string): string {
	return text.replace(/[\\%_]/g, "\\$&");
}

type LooseDatabase = Record<string, Record<string, unknown>>;

let compiler: Kysely<LooseDatabase> | null = null;

/**
 * Gets a Kysely that only compiles; it never connects anywhere.
 *
 * @returns The compiler.
 */
function cold(): Kysely<LooseDatabase> {
	compiler ??= new Kysely<LooseDatabase>({
		dialect: {
			createAdapter: () => new PostgresAdapter(),
			createDriver: () => new DummyDriver(),
			createIntrospector: database => new PostgresIntrospector(database),
			createQueryCompiler: () => new PostgresQueryCompiler()
		}
	});

	return compiler;
}

/** A result column: what's shown, and whether it can be edited. */
export interface ResultField extends FieldInfo {
	readonly label: string;
	readonly column: string;
	readonly path?: string[];
	readonly isKey: boolean;
	readonly isEditable: boolean;
}

/**
 * Lists the columns a builder query returns. The key's columns are always among them, so any row
 * can be edited.
 *
 * @param query The query, which must have passed checkQuery.
 * @param paths The config paths.
 * @returns The columns, in order.
 */
export function resultFields(query: BuilderQuery, paths: ConfigPaths): readonly ResultField[] {
	const table = query.table as CatalogTableName;
	const key = keyOf(table);
	const chosen: Field[] = query.columns.length
		? [...query.columns]
		: Object.keys(columnsOf(table)).map(column => ({ column }));

	for (const column of [...key].reverse())
		if (!chosen.some(field => field.column === column && !field.path))
			chosen.unshift({ column });

	return chosen.map(field => {
		const info = fieldInfo(table, field, paths) as FieldInfo;
		const isKey = !field.path && key.includes(field.column);

		return {
			...info,
			label: fieldLabel(field),
			column: field.column,
			...(field.path ? { path: field.path } : {}),
			isKey,
			isEditable: !isKey && !field.path && info.kind !== "bytes"
		};
	});
}

/**
 * Compiles a builder query.
 *
 * @param query The query, which must have passed checkQuery.
 * @param paths The config paths.
 * @returns The SQL and its parameters.
 */
export function compileQuery(query: BuilderQuery, paths: ConfigPaths): CompiledQuery {
	const table = query.table as CatalogTableName;
	let builder = cold()
		.selectFrom(table)
		.select(
			resultFields(query, paths).map(field => sql`${read(field, false)}`.as(field.label))
		);

	for (const condition of query.where)
		builder = builder.where(
			where(fieldInfo(table, condition, paths) as FieldInfo, condition)
		);

	for (const entry of query.order)
		builder = builder.orderBy(
			sql`${sql.id(entry.column)} ${sql.raw(entry.direction === "desc" ? "DESC NULLS LAST" : "ASC NULLS FIRST")}`
		);

	return builder.limit(query.limit).compile();
}

/**
 * Checks one row's changes against the catalog. Config columns must also still follow their
 * config's schema, when there's a check for it.
 *
 * @param edit The changes.
 * @param check Checks config columns; only the server has it.
 * @returns The problems, if any.
 */
export function checkEdit(edit: RowEdit, check?: ConfigCheck): readonly string[] {
	if (!isTable(edit.table)) return [`There's no table ${edit.table}.`];

	const table = edit.table;
	const key = keyOf(table);
	const problems: string[] = [];

	if (!key.length) return [`${table} has no key, so its rows can't be edited.`];

	if (
		Object.keys(edit.key).length !== key.length ||
		key.some(column => !Object.hasOwn(edit.key, column))
	)
		problems.push("The row's key doesn't match its table.");

	for (const column of key) {
		const info = fieldInfo(table, { column }, NO_PATHS) as FieldInfo;

		if (!valueSchema(info).safeParse(edit.key[column]).success)
			problems.push(`The row's ${column} isn't valid.`);
	}

	const changes = Object.entries(edit.set);

	if (!changes.length) problems.push("Nothing changes.");

	for (const [column, value] of changes) {
		const info = fieldInfo(table, { column }, NO_PATHS);

		if (typeof info === "string") {
			problems.push(info);
			continue;
		}

		if (key.includes(column) || info.kind === "bytes") {
			problems.push(`${column} can't be edited here.`);
			continue;
		}

		const problem = checkValue(table, column, info, value, check);

		if (problem) problems.push(problem);
	}

	return problems;
}

/**
 * Checks a new value for a column.
 *
 * @param table The table.
 * @param column The column.
 * @param info What it holds.
 * @param value The value.
 * @param check Checks config columns; only the server has it.
 * @returns A problem, or null.
 */
export function checkValue(
	table: string,
	column: string,
	info: FieldInfo,
	value: unknown,
	check?: ConfigCheck
): string | null {
	if (value === null) return info.isNullable ? null : `${column} can't be empty.`;

	if (info.kind === "json") {
		if (JSON.stringify(value).length > 1_000_000) return `${column} is too large.`;

		return check?.(table, column, value) ?? null;
	}

	const schema = info.isList ? z.array(valueSchema(info)).max(1000) : valueSchema(info);

	return schema.safeParse(value).success ? null : `${column} needs a valid value.`;
}

/**
 * Compiles one row's changes. It must have passed checkEdit.
 *
 * @param edit The changes.
 * @returns The SQL and its parameters.
 */
export function compileEdit(edit: RowEdit): CompiledQuery {
	const table = edit.table as CatalogTableName;
	const set = Object.fromEntries(
		Object.entries(edit.set).map(([column, value]) => {
			const info = fieldInfo(table, { column }, NO_PATHS) as FieldInfo;

			return [column, write(value, info)];
		})
	);
	let builder = cold().updateTable(table).set(set);

	for (const column of keyOf(table))
		builder = builder.where(
			sql<boolean>`${sql.id(column)} = ${param(edit.key[column], fieldInfo(table, { column }, NO_PATHS) as FieldInfo)}`
		);

	return builder.compile();
}

/**
 * Writes a new value for a column.
 *
 * @param value The value.
 * @param info What the column holds.
 * @returns The expression.
 */
function write(value: unknown, info: FieldInfo): RawBuilder<unknown> {
	if (value === null) return sql`NULL`;
	// The JSON goes as text: a jsonb parameter would make the driver encode it a second time,
	// saving it as one JSON string.
	if (info.kind === "json") return sql`${JSON.stringify(value)}::text::jsonb`;
	// Arrays go as JSON, which needs no driver support for array parameters.
	if (info.isList)
		return sql`ARRAY(SELECT jsonb_array_elements_text(${JSON.stringify(value)}::text::jsonb))::${sql.raw(`${CASTS[info.kind] ?? "text"}[]`)}`;

	return param(value, info);
}

/**
 * Finds an enum's name from its values.
 *
 * @param info The field.
 * @returns The enum's name.
 */
function enumNameOf(info: FieldInfo): string {
	const entry = Object.entries(CatalogEnums).find(([, values]) => values === info.values);

	if (!entry) throw new Error("That enum isn't in the catalog.");

	return entry[0];
}

/**
 * Shows compiled SQL with its parameters written in, for reading. Never run this text.
 *
 * @param query The compiled query.
 * @returns The SQL.
 */
export function readable(query: CompiledQuery): string {
	return query.sql.replace(/\$(\d+)/g, (_match, index: string) => {
		const value = query.parameters[Number(index) - 1];

		if (value === null || value === undefined) return "NULL";
		if (typeof value === "number" || typeof value === "boolean") return String(value);

		return `'${String(value).replaceAll("'", "''")}'`;
	});
}
