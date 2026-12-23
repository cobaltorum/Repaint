/// <reference types="bun" />
/**
 * Builds the gateway or the bot into one executable with Bun's ahead-of-time compiler. Run it once
 * the service and the packages it uses are compiled to dist:
 *
 *   bun scripts/Aot.ts gateway     writes repaint/backend/gateway/dist/gateway-aot
 *   bun scripts/Aot.ts bot         writes repaint/backend/bot/dist/bot-aot
 *
 * The compiler follows every import it can read. What a service only finds at run time is listed
 * here so it's compiled in too: the handler folders it imports file by file, and Pino's worker
 * threads with the transports they start.
 */
import { readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";

// This file lives in scripts/, one folder below the repository root.
const root = join(import.meta.dir, "..");

/**
 * Modules that libraries load only when they're installed, and that the services don't install.
 */
const OPTIONAL_MODULES = ["zlib-sync", "supports-color"];

/**
 * A service built ahead of time.
 */
interface AotService {
	/** Where it lives, from the repository root. */
	readonly folder: string;
	/** Its compiled entry, from its folder. */
	readonly entry: string;
	/** Folders of handlers it lists and imports when it starts, from its folder. */
	readonly handlers: readonly string[];
	/** Pino transport targets its logger starts in worker threads. */
	readonly transports: readonly string[];
}

export const AOT_SERVICES = {
	gateway: {
		folder: "repaint/backend/gateway",
		entry: "dist/index.js",
		handlers: [],
		transports: ["pino-pretty"]
	},
	bot: {
		folder: "repaint/backend/bot",
		entry: "dist/index.js",
		handlers: ["dist/commands", "dist/components", "dist/events", "dist/routes"],
		transports: ["pino-pretty", "@axiomhq/pino"]
	}
} as const satisfies Record<string, AotService>;

export type AotServiceName = keyof typeof AOT_SERVICES;

/**
 * Stops with a message when this Bun is too old for the AOT compiler.
 */
export function requireAotBun(): void {
	if (Bun.semver.satisfies(Bun.version, ">=1.5.0")) return;

	console.error(`Building ahead of time needs Bun 1.5 or newer, and this is ${Bun.version}.`);
	process.exit(1);
}

/**
 * The executable a service's build writes.
 *
 * @param name The service.
 */
export function aotOutfile(name: AotServiceName): string {
	return join(root, AOT_SERVICES[name].folder, "dist", `${name}-aot`);
}

/**
 * Every handler file a service imports from a folder at run time, as its loader picks them.
 *
 * @param folder The handler folder.
 */
function handlerFiles(folder: string): string[] {
	return readdirSync(folder, { withFileTypes: true }).flatMap(entry => {
		const path = join(folder, entry.name);
		if (entry.isDirectory()) return handlerFiles(path);
		if (!entry.name.endsWith(".js") || entry.name === "index.js") return [];
		return /\.(test|spec)\.js$/.test(entry.name) ? [] : [path];
	});
}

/**
 * The `bun build` command that compiles a service ahead of time.
 *
 * @param name The service.
 */
export function aotCommand(name: AotServiceName): string[] {
	const service: AotService = AOT_SERVICES[name];
	const cwd = join(root, service.folder);
	const resolve = createRequire(join(cwd, "package.json")).resolve;
	// thread-stream is Pino's own dependency, so it's found from Pino's folder.
	const pino = resolve("pino/lib/worker.js");
	const workers = [
		pino,
		createRequire(pino).resolve("thread-stream/lib/worker.js"),
		...service.transports.map(target => resolve(target))
	];

	return [
		process.execPath,
		"build",
		"--compile",
		"--aot",
		join(cwd, service.entry),
		...service.handlers.flatMap(folder => handlerFiles(join(cwd, folder))),
		...workers,
		...service.handlers.flatMap(folder => ["--asset", join(cwd, folder)]),
		// Optional modules their libraries load inside a try: discord.js runs without zlib-sync, and
		// debug without supports-color. Left out, they don't warn as missing.
		...OPTIONAL_MODULES.flatMap(module => ["--external", module]),
		"--outfile",
		aotOutfile(name)
	];
}

if (import.meta.main) {
	const name = process.argv[2];

	if (!name || !(name in AOT_SERVICES)) {
		console.error(`Usage: bun scripts/Aot.ts <${Object.keys(AOT_SERVICES).join("|")}>`);
		process.exit(1);
	}

	requireAotBun();

	const build = Bun.spawn(aotCommand(name as AotServiceName), {
		stdout: "inherit",
		stderr: "inherit"
	});

	process.exit(await build.exited);
}
