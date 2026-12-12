import { expect, test } from "bun:test";

import { readUndoKey, step } from "@/lib/History";

const start = { value: 0, past: [] as number[], future: [] as number[], group: null };

test("undo and redo walk the history, and a new change clears redo", () => {
	let state = step(start, { type: "set", value: 1, source: "a", at: 0 });

	state = step(state, { type: "set", value: 2, source: "b", at: 10 });
	state = step(state, { type: "undo" });
	expect(state.value).toBe(1);
	state = step(state, { type: "redo" });
	expect(state.value).toBe(2);
	state = step(state, { type: "undo" });
	state = step(state, { type: "set", value: 5, source: "c", at: 20 });
	expect(state.future).toEqual([]);
	expect(step(state, { type: "redo" })).toBe(state);
});

test("quick changes from one control share a step; others don't", () => {
	let state = step(start, { type: "set", value: 1, source: "input", at: 0 });

	state = step(state, { type: "set", value: 2, source: "input", at: 300 });
	expect(state.past).toEqual([0]);
	state = step(state, { type: "set", value: 3, source: "input", at: 2000 });
	state = step(state, { type: "set", value: 4, source: "switch", at: 2100 });
	expect(state.past).toEqual([0, 2, 3]);
});

test("reset starts over and replace keeps the history", () => {
	let state = step(start, { type: "set", value: 1, source: null, at: 0 });

	expect(step(state, { type: "replace", value: 9 }).past).toEqual([0]);
	state = step(state, { type: "reset", value: 7 });
	expect(state).toEqual({ value: 7, past: [], future: [], group: null });
});

test("shortcuts are read, but not while typing", () => {
	const key = (key: string, extra: object = {}) => ({
		ctrlKey: true,
		metaKey: false,
		shiftKey: false,
		altKey: false,
		key,
		target: null,
		defaultPrevented: false,
		...extra
	});

	expect(readUndoKey(key("z"))).toBe("undo");
	expect(readUndoKey(key("Z", { shiftKey: true }))).toBe("redo");
	expect(readUndoKey(key("y"))).toBe("redo");
	expect(readUndoKey(key("z", { ctrlKey: false }))).toBe(null);
	expect(readUndoKey(key("z", { defaultPrevented: true }))).toBe(null);
});
