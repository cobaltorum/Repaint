import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import { tanstackStart } from "@tanstack/react-start/plugin/vite";
import { defineConfig, loadEnv } from "vite";

import react from "@vitejs/plugin-react";

/** The package directory, which holds the app's environment files. */
const EnvironmentDirectory = fileURLToPath(new URL(".", import.meta.url));

/** The Vite configuration for paint.blue. */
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
		// It finds its WebAssembly files next to itself, so it has to stay a file of its own.
		optimizeDeps: { exclude: ["@repaint/rules"] },
		ssr: { external: ["@repaint/rules"] },
		resolve: { alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) } },
		server: { host: "127.0.0.1", port: 3_002 },
		preview: { host: "127.0.0.1", port: 3_002 },
		plugins: [tailwindcss(), tanstackStart(), react()]
	};
});
