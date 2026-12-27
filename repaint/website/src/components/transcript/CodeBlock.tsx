import { lazy, type ReactElement, Suspense } from "react";

const CodeHighlight = lazy(() => import("@/components/transcript/CodeHighlight"));
const MAX_HIGHLIGHT_LENGTH = 8_000;

/**
 * Displays a code fence immediately, loading language grammars only when a named fence needs them.
 * Oversized and unnamed fences remain readable without loading the highlighter.
 *
 * @param props - The original code and optional language captured from its fence.
 * @returns A code block with a plain-text fallback while highlighting loads.
 */
export function CodeBlock({ text, language }: { text: string; language?: string }): ReactElement {
	return (
		<pre>
			<code>
				{language && text.length <= MAX_HIGHLIGHT_LENGTH ? (
					<Suspense fallback={text}>
						<CodeHighlight text={text} language={language} />
					</Suspense>
				) : (
					text
				)}
			</code>
		</pre>
	);
}
