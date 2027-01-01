import { defineConfig } from "vitest/config";

export default defineConfig({
	// Tests import the app through its @/* alias.
	resolve: { tsconfigPaths: true },
	test: {
		include: ["tests/**/*.test.ts", "tests/**/*.test.tsx"],
		environment: "node"
	}
});
