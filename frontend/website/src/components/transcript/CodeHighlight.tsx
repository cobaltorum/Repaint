import { common, createLowlight } from "lowlight";
import { type ReactNode, useMemo } from "react";

/**
 * Only text and span children are consumed from the highlighter's AST.
 */
interface HighlightNode {
	type: string;
	value?: string;
	properties?: Record<string, unknown>;
	children?: readonly HighlightNode[];
}

const Highlighter = createLowlight(common);

/**
 * Highlights a named code fence without HTML injection or automatic language detection.
 * Unknown languages and oversized blocks remain fully readable as plain code.
 *
 * @param props - The original code and the optional language captured from its fence.
 * @returns Only React text and highlighting spans for the enclosing code block.
 */
export default function CodeHighlight({
	text,
	language
}: {
	text: string;
	language?: string;
}): ReactNode {
	const contents = useMemo(() => {
		if (!language || !Highlighter.registered(language)) return text;

		try {
			return renderTokens(Highlighter.highlight(language, text).children);
		} catch {
			return text;
		}
	}, [text, language]);

	return contents;
}

/**
 * Converts highlight tokens to spans; source code can never provide HTML or attributes.
 */
function renderTokens(nodes: readonly HighlightNode[], depth = 0): ReactNode {
	return nodes.map((node, index) => {
		if (node.type === "text") return node.value ?? "";
		if (depth > 32 || !node.children) return null;

		const classes = node.properties?.className;
		const className = Array.isArray(classes)
			? classes
					.filter(value => typeof value === "string" && /^[\w-]+$/.test(value))
					.join(" ")
			: undefined;

		return (
			<span className={className} key={index}>
				{renderTokens(node.children, depth + 1)}
			</span>
		);
	});
}
