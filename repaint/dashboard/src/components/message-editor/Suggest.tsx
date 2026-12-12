import type { ResponseVariableDefinitions } from "@repaint/responses";
import { Hash, Shield, Variable } from "lucide-react";
import { useId, useState, type KeyboardEvent, type RefObject } from "react";

import { cn } from "@/lib/Utils";
import type { Channel, Role } from "@/lib/Types";

/** The most suggestions shown at once. */
const MAX_SUGGESTIONS = 8;

export interface Suggestion {
	/** What replaces the text being completed. */
	readonly insert: string;
	readonly label: string;
	readonly detail: string;
	readonly kind: "variable" | "channel" | "role";
}

/** What a field completes: `${variables}` in text, bare names in expressions, or an ID. */
export type SuggestMode = "template" | "expression" | "id";

export interface SuggestSource {
	readonly mode: SuggestMode;
	readonly variables: ResponseVariableDefinitions;
	readonly channels?: readonly Channel[];
	readonly roles?: readonly Role[];
	/** For an ID field, which IDs fit; everything fits when left out. */
	readonly idKinds?: readonly ("channel" | "role" | "user")[];
}

/**
 * What's being typed at the caret and what could finish it. The match is the text to replace.
 */
export function findSuggestions(
	text: string,
	caret: number,
	source: SuggestSource
): { readonly start: number; readonly suggestions: Suggestion[] } | null {
	const before = text.slice(0, caret);
	const variables = Object.entries(source.variables).filter(
		([, definition]) => definition.type !== "collection"
	);
	const byName = (query: string, filter: (name: string) => boolean = () => true) => {
		const lower = query.toLowerCase();

		return variables
			.filter(([name]) => filter(name) && name.toLowerCase().includes(lower))
			.sort(
				([left], [right]) =>
					Number(!left.toLowerCase().startsWith(lower)) -
					Number(!right.toLowerCase().startsWith(lower))
			);
	};

	if (source.mode === "template") {
		const match = /\$\{?([\w.]*)$/.exec(before);

		if (!match) return null;

		return {
			start: match.index,
			suggestions: byName(match[1]!).map(([name, definition]) => ({
				insert: `\${${  name  }}`,
				label: name,
				detail: definition.description,
				kind: "variable"
			}))
		};
	}

	if (source.mode === "expression") {
		const match = /[A-Za-z_][\w.]*$/.exec(before);

		if (!match || match[0].length < 2) return null;

		return {
			start: match.index,
			suggestions: byName(match[0]).map(([name, definition]) => ({
				insert: name,
				label: name,
				detail: definition.description,
				kind: "variable"
			}))
		};
	}

	// An ID field completes its whole value.
	const query = before.trim();

	if (!query) return null;

	if (query.startsWith("$")) {
		const name = query.replace(/^\$\{?/, "");

		return {
			start: 0,
			suggestions: byName(name, entry => /(^|[._])id$/.test(entry)).map(
				([entry, definition]) => ({
					insert: `\${${  entry  }}`,
					label: entry,
					detail: definition.description,
					kind: "variable"
				})
			)
		};
	}

	const lower = query.replace(/^[#@]/, "").toLowerCase();
	const fits = (kind: "channel" | "role") => !source.idKinds || source.idKinds.includes(kind);
	const matches = (name: string, id: string) =>
		name.toLowerCase().includes(lower) || id.startsWith(lower);

	return {
		start: 0,
		suggestions: [
			...(fits("channel") ? (source.channels ?? []) : [])
				.filter(channel => matches(channel.name, channel.id))
				.map(channel => ({
					insert: channel.id,
					label: `#${channel.name}`,
					detail: channel.id,
					kind: "channel" as const
				})),
			...(fits("role") ? (source.roles ?? []) : [])
				.filter(role => matches(role.name, role.id))
				.map(role => ({
					insert: role.id,
					label: `@${role.name}`,
					detail: role.id,
					kind: "role" as const
				}))
		]
	};
}

const ICONS = { variable: Variable, channel: Hash, role: Shield } as const;

/**
 * Replaces part of a field's text the way typing would, so Ctrl+Z takes it back out. Setting the
 * value from code would skip the browser's undo.
 *
 * @param fallback Sets the whole text, for a browser that can't insert this way.
 */
export function insertText(
	element: HTMLInputElement | HTMLTextAreaElement | null,
	start: number,
	end: number,
	text: string,
	fallback: (value: string) => void
) {
	if (element) {
		element.focus();
		element.setSelectionRange(start, end);
		// Fires a normal input event, so the field's onChange gets the new text.
		// eslint-disable-next-line typescript/no-deprecated
		if (document.execCommand("insertText", false, text)) return;
	}

	const value = element?.value ?? "";

	fallback(value.slice(0, start) + text + value.slice(end));
	requestAnimationFrame(() =>
		element?.setSelectionRange(start + text.length, start + text.length)
	);
}

/**
 * Autocomplete for a text field: wires its keys and renders the list under it. The field keeps
 * its own value; picking a suggestion replaces what's being typed.
 */
export function useSuggest({
	input,
	value,
	source,
	onChange
}: {
	readonly input: RefObject<HTMLInputElement | HTMLTextAreaElement | null>;
	readonly value: string;
	readonly source: SuggestSource;
	readonly onChange: (value: string) => void;
}) {
	const id = useId();
	const [caret, setCaret] = useState<number | null>(null);
	const [active, setActive] = useState(0);
	const [dismissed, setDismissed] = useState<string | null>(null);
	const found = caret === null ? null : findSuggestions(value, caret, source);
	const suggestions = found?.suggestions.slice(0, MAX_SUGGESTIONS) ?? [];
	const isOpen = suggestions.length > 0 && dismissed !== value;
	const index = Math.min(active, Math.max(0, suggestions.length - 1));

	const pick = (suggestion: Suggestion) => {
		if (!found || caret === null) return;

		setDismissed(value.slice(0, found.start) + suggestion.insert + value.slice(caret));
		insertText(input.current, found.start, caret, suggestion.insert, onChange);
	};

	const track = () => setCaret(input.current?.selectionStart ?? null);

	return {
		isOpen,
		fieldProps: {
			role: "combobox",
			"aria-autocomplete": "list" as const,
			"aria-expanded": isOpen,
			"aria-controls": isOpen ? id : undefined,
			"aria-activedescendant": isOpen ? `${id}-${index}` : undefined,
			onSelect: track,
			onFocus: track,
			onBlur: () => setCaret(null),
			onKeyDown: (event: KeyboardEvent) => {
				if (!isOpen) return;

				if (event.key === "ArrowDown" || event.key === "ArrowUp") {
					event.preventDefault();
					setActive(
						(index + (event.key === "ArrowDown" ? 1 : -1) + suggestions.length) %
							suggestions.length
					);
				} else if (event.key === "Enter" || event.key === "Tab") {
					event.preventDefault();
					pick(suggestions[index]!);
				} else if (event.key === "Escape") {
					// The editor checks aria-expanded, so Esc closes this list before the dialog.
					setDismissed(value);
				}
			}
		},
		list: isOpen ? (
			<ul
				id={id}
				role="listbox"
				className="absolute top-full right-0 left-0 z-20 mt-1 grid max-h-72 overflow-y-auto rounded-[6px] bg-secondary p-1.5 text-left text-foreground shadow-[0_12px_32px_rgb(0_0_0/0.5)] duration-100 animate-in fade-in slide-in-from-top-1"
			>
				{suggestions.map((suggestion, position) => {
					const Icon = ICONS[suggestion.kind];

					return (
						<li
							key={`${suggestion.kind}:${suggestion.insert}`}
							id={`${id}-${position}`}
							role="option"
							aria-selected={position === index}
							className="flex cursor-pointer items-start gap-2.5 rounded-[4px] px-2.5 py-2 aria-selected:bg-control-hover"
							// Keeps focus in the field so the caret stays put.
							onMouseDown={event => event.preventDefault()}
							onMouseEnter={() => setActive(position)}
							onClick={() => pick(suggestion)}
						>
							<Icon
								aria-hidden="true"
								className="mt-0.5 size-4 shrink-0 text-subtle"
							/>
							<span className="grid min-w-0 gap-0.5">
								<span
									className={cn(
										"truncate text-[14.5px]",
										suggestion.kind === "variable" &&
											"font-mono text-lilac"
									)}
								>
									{suggestion.label}
								</span>
								<span className="truncate text-[13.5px] text-muted-foreground">
									{suggestion.detail}
								</span>
							</span>
						</li>
					);
				})}
			</ul>
		) : null
	};
}

/**
 * Whether the focused field has its suggestions open, so Esc closes them rather than a dialog.
 */
export function isSuggesting(): boolean {
	const element = document.activeElement;

	return (
		element?.getAttribute("role") === "combobox" &&
		element.getAttribute("aria-expanded") === "true"
	);
}
