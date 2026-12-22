import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import { tanstackStart } from "@tanstack/react-start/plugin/vite";
import { defineConfig, loadEnv } from "vite";

import react from "@vitejs/plugin-react";

/** The package directory, which holds the app's environment files. */
const EnvironmentDirectory = fileURLToPath(new URL(".", import.meta.url));

/** The server-only settings the .env file stands in for during development. */
const ServerEnvironmentKeys = [
	"DISCORD_CLIENT_ID",
	"DISCORD_CLIENT_SECRET",
	"DEVPANEL_ORIGIN",
	"DEVPANEL_DEVELOPERS",
	"DEVPANEL_TOTP_SECRETS",
	"DEVPANEL_DATABASE_URL",
	"DEVPANEL_READ_DATABASE_URL",
	"DEVPANEL_REDIS_URL",
	"DEVPANEL_TRUST_PROXY",
	"LOG_LEVEL"
] as const;

/** The Vite configuration for the dev panel. */
export default defineConfig(({ mode }) => {
	const env = loadEnv(mode, EnvironmentDirectory, "");

	for (const key of ServerEnvironmentKeys) {
		if (!process.env[key] && env[key]) process.env[key] = env[key];
	}

	return {
		envDir: EnvironmentDirectory,
		// Nothing prefixed for the browser: every setting here is a server secret.
		envPrefix: "DEVPANEL_PUBLIC_",
		// The config schemas the SQL builder checks configs with use the native regex module, which
		// loads on the server only.
		optimizeDeps: { exclude: ["@repaint/regex"] },
		ssr: { external: ["@repaint/regex"] },
		// zlib-sync is an optional @discordjs/ws addon it loads lazily and skips when missing.
		build: { rolldownOptions: { external: ["zlib-sync"] } },
		resolve: { alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) } },
		server: { host: "127.0.0.1", port: 3_007 },
		preview: { host: "127.0.0.1", port: 3_007 },
		plugins: [tailwindcss(), tanstackStart(), react()]
	};
});
