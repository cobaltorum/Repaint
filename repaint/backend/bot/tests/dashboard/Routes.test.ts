import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { generateRoutes, OUTPUT } from "../../../../../scripts/Routes.js";

describe("the dashboard's route map", () => {
	it("matches the route files", { timeout: 120_000 }, async () => {
		const committed = readFileSync(OUTPUT, "utf8").replace(/\r\n/g, "\n");

		// When this fails, run `bun run routes:generate` and commit the result.
		expect(committed).toBe(await generateRoutes());
	});
});
