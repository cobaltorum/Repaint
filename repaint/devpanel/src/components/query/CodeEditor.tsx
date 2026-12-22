import { autocompletion, closeBrackets, completionKeymap } from "@codemirror/autocomplete";
import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
import { json } from "@codemirror/lang-json";
import { PostgreSQL, sql } from "@codemirror/lang-sql";
import { HighlightStyle, bracketMatching, syntaxHighlighting } from "@codemirror/language";
import { EditorState } from "@codemirror/state";
import {
	EditorView,
	drawSelection,
	highlightActiveLine,
	keymap,
	lineNumbers,
	placeholder as placeholderText
} from "@codemirror/view";
import { Catalog } from "@repaint/database/catalog";
import { tags } from "@lezer/highlight";
import { useEffect, useRef, type ReactNode } from "react";

import { cn } from "@/lib/Utils";

/** Every table and its columns, for completing names in SQL. */
const SCHEMA = Object.fromEntries(
	Object.entries(Catalog).map(([table, entry]) => [table, Object.keys(entry.columns)])
);

const theme = EditorView.theme(
	{
		"&": { height: "100%", fontSize: "14.5px", backgroundColor: "transparent" },
		"&.cm-focused": { outline: "none" },
		".cm-scroller": {
			fontFamily: "ui-monospace, 'Cascadia Code', 'SF Mono', Menlo, monospace",
			lineHeight: "1.65"
		},
		".cm-content": { caretColor: "var(--lilac)", padding: "10px 0" },
		".cm-cursor": { borderLeftColor: "var(--lilac)", borderLeftWidth: "2px" },
		".cm-gutters": { backgroundColor: "transparent", border: "none", color: "var(--subtle)" },
		".cm-lineNumbers .cm-gutterElement": { padding: "0 10px 0 14px", minWidth: "40px" },
		".cm-activeLine": { backgroundColor: "rgb(220 228 240 / 0.035)" },
		".cm-activeLineGutter": {
			backgroundColor: "transparent",
			color: "var(--muted-foreground)"
		},
		"&.cm-focused .cm-selectionBackground, .cm-selectionBackground": {
			backgroundColor: "rgb(88 101 242 / 0.32) !important"
		},
		".cm-matchingBracket": { backgroundColor: "rgb(165 173 248 / 0.18)", outline: "none" },
		".cm-placeholder": { color: "var(--subtle)" },
		".cm-tooltip": {
			border: "none",
			borderRadius: "10px",
			backgroundColor: "var(--popover)",
			boxShadow: "0 0 0 1px rgb(255 255 255 / 0.06), 0 12px 32px rgb(0 0 0 / 0.5)",
			overflow: "hidden"
		},
		".cm-tooltip-autocomplete > ul": { fontFamily: "inherit", maxHeight: "260px" },
		".cm-tooltip-autocomplete > ul > li": { padding: "4px 10px !important" },
		".cm-tooltip-autocomplete > ul > li[aria-selected]": {
			backgroundColor: "var(--control-hover)",
			color: "var(--foreground)"
		},
		".cm-completionDetail": { color: "var(--subtle)", fontStyle: "normal" }
	},
	{ dark: true }
);

const highlight = HighlightStyle.define([
	{ tag: [tags.keyword, tags.operatorKeyword, tags.modifier], color: "#a5adf8" },
	{ tag: [tags.string, tags.special(tags.string)], color: "#7fd6b0" },
	{ tag: [tags.number, tags.bool, tags.null], color: "#f5c264" },
	{ tag: [tags.propertyName, tags.special(tags.name)], color: "#d1d5fb" },
	{ tag: [tags.typeName, tags.standard(tags.name)], color: "#8fb8f0" },
	{
		tag: [tags.comment, tags.lineComment, tags.blockComment],
		color: "#8b97a7",
		fontStyle: "italic"
	},
	{ tag: [tags.punctuation, tags.bracket, tags.operator], color: "#bcc5d2" }
]);

/**
 * A code editor for SQL or JSON, themed like the panel. Loaded only when it's first shown.
 *
 * @param props The text, what it's written in, what changing it does, and what Ctrl+Enter does.
 * @returns The editor.
 */
export function CodeEditor({
	value,
	language,
	onChange,
	onRun,
	label,
	placeholder,
	isAutoFocused = false,
	className
}: {
	readonly value: string;
	readonly language: "sql" | "json";
	readonly onChange: (value: string) => void;
	readonly onRun?: () => void;
	readonly label: string;
	readonly placeholder?: string;
	readonly isAutoFocused?: boolean;
	readonly className?: string;
}): ReactNode {
	const host = useRef<HTMLDivElement>(null);
	const view = useRef<EditorView | null>(null);
	const latest = useRef({ onChange, onRun });

	latest.current = { onChange, onRun };

	useEffect(() => {
		if (!host.current) return;

		const editor = new EditorView({
			parent: host.current,
			state: EditorState.create({
				doc: value,
				extensions: [
					lineNumbers(),
					history(),
					drawSelection(),
					highlightActiveLine(),
					bracketMatching(),
					closeBrackets(),
					autocompletion({ icons: false }),
					syntaxHighlighting(highlight),
					theme,
					EditorView.lineWrapping,
					EditorView.contentAttributes.of({ "aria-label": label }),
					...(placeholder ? [placeholderText(placeholder)] : []),
					language === "sql"
						? sql({
								dialect: PostgreSQL,
								schema: SCHEMA,
								upperCaseKeywords: true
							})
						: json(),
					keymap.of([
						{
							key: "Mod-Enter",
							preventDefault: true,
							run: () => {
								latest.current.onRun?.();

								return true;
							}
						},
						...completionKeymap,
						...defaultKeymap,
						...historyKeymap,
						indentWithTab
					]),
					EditorView.updateListener.of(update => {
						if (update.docChanged)
							latest.current.onChange(update.state.doc.toString());
					})
				]
			})
		});

		view.current = editor;

		if (isAutoFocused) editor.focus();

		return () => {
			editor.destroy();
			view.current = null;
		};
		// The editor is made once per language; later values arrive through the effect below.
	}, [language]);

	useEffect(() => {
		const editor = view.current;

		if (editor && editor.state.doc.toString() !== value)
			editor.dispatch({
				changes: { from: 0, to: editor.state.doc.length, insert: value }
			});
	}, [value]);

	return <div ref={host} className={cn("min-h-0 overflow-hidden", className)} />;
}
