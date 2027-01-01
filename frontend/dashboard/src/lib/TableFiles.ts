/** A JSON object, as read from an imported file. */
type DraftObject = Record<string, unknown>;

function isObject(value: unknown): value is DraftObject {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * One table entry.
 */
export interface TableEntry {
	readonly key: string;
	readonly value: string;
}

/**
 * A table read from a file, before the editor checks it.
 */
export interface ImportedTable {
	readonly name: string;
	readonly description: string;
	readonly entries: readonly TableEntry[];
}

/**
 * The most entries a table holds, matching the server's limit.
 */
const MaximumEntries = 500;

/**
 * The byte-order mark spreadsheet apps add to UTF-8 files, and expect to read them as UTF-8.
 */
const ByteOrderMark = "﻿";

/**
 * Reads a table from a CSV or JSON file.
 *
 * @remarks CSV files have a key and a value per row, with an optional `key,value` header, and
 * take their name from the file name. JSON files hold a table as Repaint exports it.
 * @param file The chosen file.
 * @returns The table.
 * @throws With a message to show when the file can't be read as a table.
 */
export async function readTableFile(file: File): Promise<ImportedTable> {
	const text = (await file.text()).replace(/^﻿/, "");
	const isJson = file.name.toLowerCase().endsWith(".json") || /^\s*[[{]/.test(text);

	return isJson ? readJsonTable(text, file.name) : readCsvTable(text, file.name);
}

/**
 * Writes a table as CSV, which spreadsheet apps open directly.
 *
 * @param entries The table's entries.
 * @returns The file's text, with a header row.
 */
export function writeTableCsv(entries: readonly TableEntry[]): string {
	const rows = [["key", "value"], ...entries.map(entry => [entry.key, entry.value])];
	return `${ByteOrderMark + rows.map(row => row.map(quoteCsvField).join(",")).join("\r\n")  }\r\n`;
}

/**
 * Saves text as a file in the browser.
 *
 * @param name The file name.
 * @param text The contents.
 * @param type The media type.
 */
export function downloadText(name: string, text: string, type: string): void {
	const link = document.createElement("a");
	link.href = URL.createObjectURL(new Blob([text], { type }));
	link.download = name;
	link.click();
	URL.revokeObjectURL(link.href);
}

/**
 * Reads a JSON table, or a JSON list of entries.
 */
function readJsonTable(text: string, fileName: string): ImportedTable {
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		throw new Error("This file isn't valid JSON.");
	}

	const table = isObject(parsed) ? parsed : { entries: parsed };
	if (!Array.isArray(table.entries))
		throw new Error(
			"This file isn't a table. It needs a list of entries with a key and value."
		);

	return {
		name: typeof table.name === "string" ? table.name : nameFromFile(fileName),
		description: typeof table.description === "string" ? table.description : "",
		entries: limit(
			(table.entries as unknown[]).filter(isObject).map((entry: DraftObject) => ({
				key: String(entry.key ?? ""),
				value: String(entry.value ?? "")
			}))
		)
	};
}

/**
 * Reads a CSV table: the first column is the key, the second the value.
 */
function readCsvTable(text: string, fileName: string): ImportedTable {
	const rows = parseCsv(text).filter(row => row.some(field => field.trim()));
	if (!rows.length) throw new Error("This file has no rows.");

	const [first] = rows;
	const hasHeader =
		first![0]?.trim().toLowerCase() === "key" && first![1]?.trim().toLowerCase() === "value";
	const body = hasHeader ? rows.slice(1) : rows;

	const wide = body.findIndex(row => row.length > 2 && row.slice(2).some(field => field.trim()));
	if (wide !== -1)
		throw new Error(
			`Row ${wide + (hasHeader ? 2 : 1)} has more than two columns. Use one column for the key and one for the value.`
		);

	return {
		name: nameFromFile(fileName),
		description: "",
		entries: limit(body.map(row => ({ key: row[0] ?? "", value: row[1] ?? "" })))
	};
}

/**
 * Splits CSV text into rows of fields, handling quoted fields with commas, quotes, and line
 * breaks.
 */
function parseCsv(text: string): string[][] {
	const rows: string[][] = [];
	let row: string[] = [];
	let field = "";
	let isQuoted = false;

	for (let index = 0; index < text.length; index++) {
		const character = text[index]!;

		if (isQuoted) {
			if (character !== '"') field += character;
			else if (text[index + 1] === '"') {
				field += '"';
				index++;
			} else isQuoted = false;
			continue;
		}

		if (character === '"' && field === "") isQuoted = true;
		else if (character === ",") {
			row.push(field);
			field = "";
		} else if (character === "\n" || character === "\r") {
			if (character === "\r" && text[index + 1] === "\n") index++;
			row.push(field);
			rows.push(row);
			row = [];
			field = "";
		} else field += character;
	}

	if (isQuoted) throw new Error("A quoted value in this file is never closed.");
	if (field || row.length) rows.push([...row, field]);

	return rows;
}

/**
 * Quotes a CSV field when it holds a comma, quote, or line break.
 */
function quoteCsvField(field: string): string {
	return /[",\r\n]/.test(field) ? `"${field.replace(/"/g, '""')}"` : field;
}

/**
 * Makes a table name from a file name, such as `Server Rules.csv` to `server_rules`.
 */
function nameFromFile(fileName: string): string {
	const name = fileName
		.replace(/\.[^.]+$/, "")
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "_")
		.replace(/^[^a-z]+|_+$/g, "")
		.slice(0, 32);

	return name || "imported";
}

/**
 * Checks a table fits the entry limit.
 */
function limit(entries: TableEntry[]): TableEntry[] {
	if (entries.length > MaximumEntries)
		throw new Error(
			`This file has ${entries.length} entries. A table holds up to ${MaximumEntries}.`
		);

	return entries;
}
