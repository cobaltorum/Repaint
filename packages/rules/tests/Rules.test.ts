import { expect, test } from "vitest";

import { isCommandEnabled, limitCeiling, resolveLimits } from "../src/index.js";
import { checkExpression, hasContentFlow, loadChecks, setContentScanning } from "../src/browser.js";
import {
	checkGuild,
	describeCommands,
	describeResponses,
	findLimitProblems,
	previewMessage,
	readGuild
} from "../src/server.js";

// These run the built WebAssembly files. crates/rules-wasm tests what the answers should be.

test("the server's file checks settings, and memory holds up over many calls", () => {
	const settings = readGuild({});

	for (let round = 0; round < 50; round++) {
		expect(checkGuild(settings)).toEqual({ value: settings });
		expect(checkGuild({ automod: "ünïcode 🎨" })).toHaveProperty("issues");
	}

	const limits = { ...resolveLimits(0), automod_rules: Infinity };
	expect(findLimitProblems(settings, settings, 0, limits)).toEqual([]);
	expect(describeCommands().presets.length).toBeGreaterThan(3);
	expect(describeResponses().size).toBeGreaterThan(50);
	expect(previewMessage({ content: "Hi 🎨" }, {}, {}, "message")).toMatchObject({
		status: "ready",
		body: { content: "Hi 🎨" },
		shortened: false
	});
});

test("the browser's file checks expressions and changes flows", async () => {
	await loadChecks();
	const { detection } = readGuild({});

	expect(checkExpression("1 +", {})).toHaveProperty("problem");
	expect(checkExpression("1 + 1", {})).toMatchObject({ type: { base: "number" } });
	expect(hasContentFlow(setContentScanning(detection, true, 5)!, 5)).toBe(true);
	expect(setContentScanning(detection, true, 0)).toBeNull();
});

test("small helpers follow the generated values", () => {
	const settings = readGuild({});

	expect(isCommandEnabled("ban", settings)).toBe(true);
	expect(isCommandEnabled("User Info", settings)).toBe(false);
	expect(limitCeiling("automod_rules")).toBe(400);
	expect(limitCeiling("open_cases")).toBe(Infinity);
});
