/// <reference types="bun" />
/**
 * Writes the dashboard's typed map of the bot's routes, from the route files themselves:
 *
 *   bun run routes:generate     writes packages/dashboard-contracts/src/Routes.gen.ts
 *
 * Each file under repaint/backend/bot/src/routes is read with TypeScript's checker, so the map
 * carries what each route takes and returns without the dashboard importing the bot. A route may
 * only take and return types from shared packages, since the dashboard can't see the bot's own.
 */
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import prettier from "prettier";
import ts from "typescript";

const root = fileURLToPath(new URL("..", import.meta.url))
	.replace(/\\/g, "/")
	.replace(/\/$/, "");
const bot = `${root}/repaint/backend/bot`;
const routesFolder = `${bot}/src/routes`;
export const OUTPUT = `${root}/packages/dashboard-contracts/src/Routes.gen.ts`;

const METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"];

/**
 * Lists route files, as their path from the routes folder.
 */
function discover(folder: string, parents: string[] = []): string[][] {
	return readdirSync(folder, { withFileTypes: true })
		.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0))
		.flatMap(entry => {
			if (entry.isDirectory())
				return discover(join(folder, entry.name), [...parents, entry.name]);
			if (!entry.name.endsWith(".ts") || /\.(d|test|spec)\.ts$/.test(entry.name))
				return [];
			return [[...parents, entry.name]];
		});
}

/**
 * The URL path of a route file, the same way the bot's loader works it out.
 */
function routePath(parts: readonly string[]): string {
	return parts
		.map((part, index) => {
			const name = index === parts.length - 1 ? part.replace(/\.(js|ts)$/, "") : part;

			if (name.startsWith("$")) return `:${name.slice(1)}`;
			return name.replace(/(?<=[a-z0-9])([A-Z])/g, "-$1").toLowerCase();
		})
		.reduce((path, segment) => `${path}/${segment}`, "");
}

/**
 * The name a package is imported by, from a file inside it, or null outside a package.
 */
function packageOf(file: string): string | null {
	const match = /^(.*\/packages\/[^/]+)\//.exec(file);

	if (!match) return null;
	return (JSON.parse(readFileSync(`${match[1]}/package.json`, "utf8")) as { name: string }).name;
}

/**
 * Builds the map's source.
 *
 * @returns The formatted file.
 * @throws Error when a route uses a type the dashboard can't import.
 */
export async function generateRoutes(): Promise<string> {
	const config = ts.getParsedCommandLineOfConfigFile(
		`${bot}/tsconfig.json`,
		{},
		{
			...ts.sys,
			onUnRecoverableConfigFileDiagnostic: diagnostic => {
				throw new Error(ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n"));
			}
		}
	);

	if (!config) throw new Error("The bot's tsconfig.json couldn't be read.");

	const files = discover(routesFolder);
	const program = ts.createProgram({
		rootNames: files.map(parts => `${routesFolder}/${parts.join("/")}`),
		options: { ...config.options, noEmit: true }
	});
	const checker = program.getTypeChecker();
	const printer = ts.createPrinter({ removeComments: true });
	const imports = new Map<string, Set<string>>();
	const entries: string[] = [];
	const problems: string[] = [];

	for (const parts of files) {
		const source = program.getSourceFile(`${routesFolder}/${parts.join("/")}`)!;
		const module = checker.getSymbolAtLocation(source);
		const path = routePath(parts);

		for (const symbol of module ? checker.getExportsOfModule(module) : []) {
			if (!METHODS.includes(symbol.name)) continue;

			const key = `${symbol.name} ${path}`;
			const types = checker.getTypeOfSymbol(symbol).getProperty("types");

			if (!types) {
				problems.push(`${key} isn't made by createRoute.`);
				continue;
			}

			const shape = checker.getNonNullableType(checker.getTypeOfSymbol(types));
			const print = (name: string): string => {
				const type = checker.getTypeOfSymbol(shape.getProperty(name)!);
				const node = checker.typeToTypeNode(
					type,
					undefined,
					ts.NodeBuilderFlags.NoTruncation |
						ts.NodeBuilderFlags.UseFullyQualifiedType
				)!;

				// Types from elsewhere print as import("file").Name; shared packages become imports.
				return printer
					.printNode(ts.EmitHint.Unspecified, node, source)
					.replace(
						/import\("([^"]+)"(?:, \{ with: \{ "resolution-mode": "\w+" \} \})?\)\.(\w+)/g,
						(_, file: string, name: string) => {
							const from = packageOf(file.replace(/\\/g, "/"));

							if (!from) {
								problems.push(
									`${key} uses ${name} from ${relative(root, file)}. Move it to a shared package.`
								);
								return name;
							}

							const specifier =
								from === "@repaint/dashboard-contracts"
									? "./index.js"
									: from;
							imports.set(
								specifier,
								(imports.get(specifier) ?? new Set()).add(name)
							);
							return name;
						}
					);
			};
			const params = path
				.split("/")
				.filter(segment => segment.startsWith(":"))
				.map(
					segment =>
						`${segment.slice(1)}: ${segment === ":guildId" ? "string" : "string | number"}`
				);

			entries.push(
				`${JSON.stringify(key)}: { params: ${params.length > 0 ? `{ ${params.join("; ")} }` : "Record<string, never>"}; input: ${print("input")}; output: ${print("output")} };`
			);
		}
	}

	if (problems.length > 0) throw new Error(problems.join("\n"));

	const header = [
		"// Generated by `bun run routes:generate` from repaint/backend/bot/src/routes. Don't edit it by hand.",
		...[...imports]
			.sort(([left], [right]) => left.localeCompare(right))
			.map(
				([from, names]) =>
					`import type { ${[...names].sort().join(", ")} } from "${from}";`
			)
	];
	const source = `${header.join("\n")}\n\n/**\n * Every route the bot answers for the dashboard, by method and path.\n */\nexport interface BotRoutes {\n${entries.join("\n")}\n}\n`;
	const options = await prettier.resolveConfig(OUTPUT);

	return prettier.format(source, { ...options, filepath: OUTPUT });
}

// Bun sets import.meta.main when this file is run, not when a test imports it.
if (import.meta.main) {
	writeFileSync(OUTPUT, await generateRoutes());
	console.log(`Wrote ${relative(root, OUTPUT)}.`);
}
