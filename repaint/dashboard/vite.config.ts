import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import { tanstackStart } from "@tanstack/react-start/plugin/vite";
import { defineConfig, loadEnv } from "vite";

import react from "@vitejs/plugin-react";

/** The package directory, which holds the app's environment files. */
const EnvironmentDirectory = fileURLToPath(new URL(".", import.meta.url));

/** The Vite configuration for repaint.mt. */
export default defineConfig(({ mode }) => {
	const env = loadEnv(mode, EnvironmentDirectory, "");
	const serverEnvironmentKeys = [
		"DASHBOARD_SESSION_SECRET",
		"DISCORD_CLIENT_ID",
		"DISCORD_CLIENT_SECRET",
		"DASHBOARD_ORIGIN",
		"DASHBOARD_ENABLE_HSTS",
		"DASHBOARD_REDIS_URL",
		"LOG_LEVEL"
	] as const;

	// Server functions read these at runtime, so the .env file stands in for the real environment.
	for (const key of serverEnvironmentKeys) {
		if (!process.env[key] && env[key]) process.env[key] = env[key];
	}

	return {
		envDir: EnvironmentDirectory,
		// The native regex module loads on the server only.
		optimizeDeps: { exclude: ["@repaint/regex"] },
		ssr: { external: ["@repaint/regex"] },
		// zlib-sync is an optional @discordjs/ws addon it loads lazily and skips when missing.
		build: { rolldownOptions: { external: ["zlib-sync"] } },
		resolve: { alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) } },
		server: { host: "127.0.0.1", port: 3_002 },
		preview: { host: "127.0.0.1", port: 3_002 },
		plugins: [tailwindcss(), tanstackStart(), react()]
	};
});
