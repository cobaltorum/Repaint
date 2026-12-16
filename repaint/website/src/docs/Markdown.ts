import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import mdx from "@mdx-js/rollup";
import rehypeShiki from "@shikijs/rehype";
import remarkGfm from "remark-gfm";
import type { Plugin } from "vite";
import { listHeadings, listSections, slugify } from "./Headings.ts";

/** The part of a Markdown syntax tree's nodes this file reads. */
interface Node {
	type: string;
	value?: string;
	url?: string;
	depth?: number;
	children?: Node[];
	data?: Record<string, unknown>;
	position?: { start: { line: number } };
}

/** The guides. */
const PAGES = fileURLToPath(new URL("./pages/", import.meta.url));

/** The generated reference, whose commands each have a page of their own. */
const COMMANDS = fileURLToPath(new URL("./reference/commands.json", import.meta.url));

/**
 * Compiles the guides: GitHub's Markdown tables, highlighted code, headings that can be linked to,
 * and links that are checked. Importing a guide with `?headings` or `?sections` gives its headings,
 * or its text for the search, instead.
 *
 * @returns The Vite plugin.
 */
export function guides(): Plugin {
	const compiler = mdx({
		remarkPlugins: [remarkGfm, headingIds, checkedLinks],
		rehypePlugins: [
			[rehypeShiki, { theme: "github-dark-dimmed", langs: ["json", "ts", "http", "bash"] }]
		]
	}) as Plugin & {
		transform: (code: string, id: string) => Promise<{ code: string }> | undefined;
	};

	return {
		...compiler,
		enforce: "pre",
		transform(code, id) {
			if (id.endsWith(".mdx?headings"))
				return {
					code: `export default ${JSON.stringify(listHeadings(code))}`,
					map: null
				};
			if (id.endsWith(".mdx?sections"))
				return {
					code: `export default ${JSON.stringify(listSections(code))}`,
					map: null
				};

			return compiler.transform.call(this, code, id);
		}
	};
}

/**
 * Gives every heading the ID its address ends in.
 *
 * @returns The Markdown transform.
 */
function headingIds() {
	return (tree: Node) => {
		for (const node of tree.children ?? [])
			if (node.type === "heading")
				node.data = { ...node.data, hProperties: { id: slugify(textOf(node)) } };
	};
}

/**
 * Fails the build on a link to a docs page or heading that doesn't exist.
 *
 * @returns The Markdown transform.
 */
function checkedLinks() {
	return (tree: Node, file: { readonly path: string }) => {
		const visit = (node: Node) => {
			if (node.url?.startsWith("/docs") && !isTarget(node.url))
				throw new Error(
					`${file.path}:${node.position?.start.line ?? 0} links to ${node.url}, which doesn't exist.`
				);

			node.children?.forEach(visit);
		};

		visit(tree);
	};
}

/**
 * Checks that a docs address leads somewhere.
 *
 * @param url The address, such as `/docs/moderation/punishments#escalation`.
 * @returns Whether its page, and its heading when it names one, exist.
 */
function isTarget(url: string): boolean {
	const [path = "", hash] = url.split("#");
	const slug = path.replace(/^\/docs\/?/, "");
	if (!slug) return true;

	const page = `${PAGES}${slug}.mdx`;

	if (existsSync(page))
		return (
			!hash ||
			listHeadings(readFileSync(page, "utf8")).some(heading => heading.id === hash)
		);

	const commands = JSON.parse(readFileSync(COMMANDS, "utf8")) as { name: string }[];

	return commands.some(command => slug === `commands/${slugify(command.name)}`);
}

/**
 * Gets a node's text.
 *
 * @param node The node.
 * @returns Its text, without formatting.
 */
function textOf(node: Node): string {
	return node.value ?? (node.children ?? []).map(textOf).join("");
}
