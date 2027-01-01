import { useCallback, useState, type KeyboardEvent } from "react";

/** How many undo steps are kept. */
const UNDO_LIMIT = 100;

/** Changes from the same control closer together than this share one undo step, as typing does. */
const GROUP_MS = 700;

interface HistoryState<T> {
	readonly value: T;
	readonly past: readonly T[];
	readonly future: readonly T[];
	/** The control the last change came from, and when. */
	readonly group: { readonly source: unknown; readonly at: number } | null;
}

/**
 * Applies one action to a history. Kept apart from React so it can be tested.
 */
export function step<T>(
	state: HistoryState<T>,
	action:
		| { type: "set"; value: T; source: unknown; at: number }
		| { type: "replace"; value: T }
		| { type: "reset"; value: T }
		| { type: "undo" | "redo" }
): HistoryState<T> {
	switch (action.type) {
		case "set": {
			if (Object.is(action.value, state.value)) return state;

			const isGrouped =
				action.source != null &&
				state.group?.source === action.source &&
				action.at - state.group.at < GROUP_MS;

			return {
				value: action.value,
				past: isGrouped ? state.past : [...state.past, state.value].slice(-UNDO_LIMIT),
				future: [],
				group: { source: action.source, at: action.at }
			};
		}
		case "replace":
			return { ...state, value: action.value, group: null };
		case "reset":
			return { value: action.value, past: [], future: [], group: null };
		case "undo":
		case "redo": {
			const from = action.type === "undo" ? state.past : state.future;
			const target = from.at(-1);

			if (target === undefined) return state;

			return {
				value: target,
				past:
					action.type === "undo"
						? state.past.slice(0, -1)
						: [...state.past, state.value],
				future:
					action.type === "undo"
						? [...state.future, state.value]
						: state.future.slice(0, -1),
				group: null
			};
		}
	}
}

/**
 * A value with undo and redo.
 */
export function useHistory<T>(initial: T | (() => T)) {
	const [state, setState] = useState<HistoryState<T>>(() => ({
		value: typeof initial === "function" ? (initial as () => T)() : initial,
		past: [],
		future: [],
		group: null
	}));

	return {
		value: state.value,
		canUndo: state.past.length > 0,
		canRedo: state.future.length > 0,
		/** Changes the value as one undo step, or part of the last one while the same control is used. */
		set: useCallback((next: T | ((current: T) => T)) => {
			// Read now: by the time React runs the update, focus may have moved.
			const source = typeof document === "undefined" ? null : document.activeElement;
			const at = Date.now();

			setState(current =>
				step(current, {
					type: "set",
					value:
						typeof next === "function"
							? (next as (current: T) => T)(current.value)
							: next,
					source,
					at
				})
			);
		}, []),
		/** Changes the value without an undo step, such as to what the server saved. */
		replace: useCallback(
			(value: T) => setState(current => step(current, { type: "replace", value })),
			[]
		),
		/** Starts over from a value, with nothing to undo. */
		reset: useCallback(
			(value: T) => setState(current => step(current, { type: "reset", value })),
			[]
		),
		undo: useCallback(() => setState(current => step(current, { type: "undo" })), []),
		redo: useCallback(() => setState(current => step(current, { type: "redo" })), [])
	};
}

/**
 * Whether a key press is meant for the text being typed, so the browser's own undo handles it.
 */
function isTyping(target: EventTarget | null): boolean {
	if (target === null || !(target instanceof HTMLElement)) return false;
	if (target.isContentEditable || target instanceof HTMLTextAreaElement) return true;

	return (
		target instanceof HTMLInputElement &&
		!["checkbox", "radio", "button", "submit", "range", "color", "file"].includes(target.type)
	);
}

/**
 * Whether a key press is undo (Ctrl+Z) or redo (Ctrl+Y or Ctrl+Shift+Z), and not for typed text.
 */
export function readUndoKey(event: {
	readonly ctrlKey: boolean;
	readonly metaKey: boolean;
	readonly shiftKey: boolean;
	readonly altKey: boolean;
	readonly key: string;
	readonly target: EventTarget | null;
	readonly defaultPrevented: boolean;
}): "undo" | "redo" | null {
	if (event.defaultPrevented || event.altKey || !(event.ctrlKey || event.metaKey)) return null;
	if (isTyping(event.target)) return null;

	const key = event.key.toLowerCase();

	if (key === "z") return event.shiftKey ? "redo" : "undo";
	if (key === "y" && !event.shiftKey) return "redo";

	return null;
}

/**
 * A dialog's key handler that undoes and redoes its own draft.
 */
export function undoKeys(history: { undo(): void; redo(): void }) {
	return (event: KeyboardEvent) => {
		const action = readUndoKey(event);

		if (!action) return;

		event.preventDefault();
		history[action]();
	};
}
