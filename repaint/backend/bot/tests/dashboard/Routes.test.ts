import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { generateRoutes, OUTPUT } from "../../../../../scripts/Routes.js";

describe("the dashboard's route map", () => {
	it("matches the route files", { timeout: 120_000 }, async () => {
		const committed = readFileSync(OUTPUT, "utf8").replace(/\r\n/g, "\n");

		// When this fails, run `bun run routes:generate` and commit the result.
		expect(committed).toBe(await generateRoutes());
	});

	it("never takes a secret in a GET's URL", () => {
		const map = readFileSync(OUTPUT, "utf8");
		// A GET's input travels in its URL, which proxies and logs may keep.
		const reads = [...map.matchAll(/"GET [^"]+": \{[^]*?input: ([^]*?);\s*output:/g)];

		expect(reads.length).toBeGreaterThan(0);
		for (const [, input] of reads)
			expect(input).not.toMatch(/\b(code|key|token|secret|password)\??:/i);
	});
});
