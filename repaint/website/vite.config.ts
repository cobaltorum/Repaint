import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import { tanstackStart } from "@tanstack/react-start/plugin/vite";
import { defineConfig, loadEnv } from "vite";

import { guides } from "./src/docs/Markdown.ts";
import react from "@vitejs/plugin-react";

/** The package directory, which holds the site's environment files. */
const EnvironmentDirectory = fileURLToPath(new URL(".", import.meta.url));

/** The Vite configuration for the public website. */
export default defineConfig(({ mode }) => {
	const env = loadEnv(mode, EnvironmentDirectory, "");

	// The server reads these at runtime, so the .env file stands in for the real environment.
	for (const key of [
		"DISCORD_CLIENT_ID",
		"WEBSITE_ORIGIN",
		"DASHBOARD_ORIGIN",
		"API_ORIGIN",
		"DISCORD_CLIENT_SECRET",
		"WEBSITE_ERASURE_SECRET",
		"WEBSITE_DATABASE_URL",
		"TRANSCRIPTS_DATABASE_URL",
		"TRANSCRIPTS_ADDRESS_HEADER",
		"TRANSCRIPTS_OLD_ORIGIN",
		"R2_ACCOUNT_ID",
		"R2_ACCESS_KEY_ID",
		"R2_SECRET_ACCESS_KEY",
		"R2_BUCKET"
	] as const) {
		if (!process.env[key] && env[key]) process.env[key] = env[key];
	}

	return {
		envDir: EnvironmentDirectory,
		resolve: { alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) } },
		server: { host: "127.0.0.1", port: 3_005 },
		preview: { host: "127.0.0.1", port: 3_005 },
		plugins: [guides(), tailwindcss(), tanstackStart(), react({ include: /\.(tsx?|mdx)$/ })]
	};
});
