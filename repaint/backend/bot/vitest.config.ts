import { defineConfig } from "vitest/config";

export default defineConfig({
	// The source imports its own folders through the tsconfig aliases, such as @lib/*.
	resolve: { tsconfigPaths: true },
	test: {
		include: ["tests/**/*.test.ts"],
		setupFiles: ["tests/Setup.ts"],
		environment: "node"
	}
});
