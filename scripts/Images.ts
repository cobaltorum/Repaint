/// <reference types="bun" />
/**
 * Decides which service images a release builds, and writes the list of images it deploys.
 *
 *   bun scripts/Images.ts changed [previous.json]       the images to build and their Dockerfiles, as JSON
 *   bun scripts/Images.ts manifest <tag> <digests> [previous.json]
 *                                                       the release's deploy.json, on stdout
 *
 * An image is rebuilt when a file its Dockerfile copies in changed since the commit in the previous
 * release's deploy.json. Without one, every image is built. Unchanged images keep the previous
 * release's digest, so a server only redeploys what changed.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

// This file lives in scripts/, one folder below the repository root.
const root = join(import.meta.dir, "..");
const REGISTRY = "ghcr.io/cobaltorum";

/** Each published image and the Dockerfile that builds it. */
export const IMAGES = {
	repaint: "repaint/backend/bot/Dockerfile",
	"repaint-gateway": "repaint/backend/gateway/Dockerfile",
	"repaint-automod": "repaint/automod-engine/Dockerfile",
	"repaint-messages": "repaint/message-ingestion/Dockerfile",
	"repaint-media": "repaint/media-ingestion/Dockerfile",
	"repaint-dashboard": "repaint/dashboard/Dockerfile",
	"repaint-devpanel": "repaint/devpanel/Dockerfile",
	"repaint-transcripts": "repaint/transcripts/Dockerfile",
	"repaint-website": "repaint/website/Dockerfile",
	"repaint-api": "repaint/api/Dockerfile"
} as const;

export type ImageName = keyof typeof IMAGES;

/**
 * What a release deploys: every image, pinned by digest, and the commit it was built from.
 */
export interface DeployManifest {
	readonly release: string;
	readonly commit: string;
	readonly images: Record<ImageName, string>;
}

/**
 * The paths a Dockerfile copies from the build context, and the Dockerfile itself.
 *
 * @param dockerfile The Dockerfile, from the repository root.
 */
export function imageInputs(dockerfile: string): string[] {
	const inputs = [dockerfile];

	for (const line of readFileSync(join(root, dockerfile), "utf8").split("\n")) {
		const words = line.trim().split(/\s+/);
		if (words[0] !== "COPY" || words.some(word => word.startsWith("--from="))) continue;

		// The last word is the destination; flags such as --chown come first.
		const sources = words.slice(1, -1).filter(word => !word.startsWith("--"));
		inputs.push(...sources.map(source => source.replace(/^\.\//, "").replace(/\/$/, "")));
	}

	return inputs;
}

/**
 * Whether a changed file is one of an image's inputs or inside one of its folders.
 *
 * @param file The changed file, from the repository root.
 * @param inputs The image's inputs.
 */
export function touchesInputs(file: string, inputs: readonly string[]): boolean {
	return inputs.some(input => input === "." || file === input || file.startsWith(`${input}/`));
}

/**
 * The images to build: those whose inputs changed since the previous release, every image the
 * previous release didn't list, or every image when there's no previous release.
 *
 * @param previous The previous release's manifest, if there was one.
 */
export function changedImages(previous: DeployManifest | null): ImageName[] {
	const names = Object.keys(IMAGES) as ImageName[];
	if (!previous) return names;

	const diff = Bun.spawnSync(["git", "diff", "--name-only", previous.commit, "HEAD"], {
		cwd: root
	});
	if (diff.exitCode !== 0) {
		throw new Error(
			`Couldn't compare with ${previous.commit}: ${diff.stderr.toString().trim()}`
		);
	}

	const files = diff.stdout.toString().split("\n").filter(Boolean);

	return names.filter(
		name =>
			!previous.images[name] ||
			files.some(file => touchesInputs(file, imageInputs(IMAGES[name])))
	);
}

/**
 * The manifest for a release: the digests built for it, and the previous release's for the rest.
 *
 * @param data The release's tag and commit, the folder of built digests, and the previous manifest.
 */
export function buildManifest(data: {
	release: string;
	commit: string;
	digestFolder: string;
	previous: DeployManifest | null;
}): DeployManifest {
	const { release, commit, digestFolder, previous } = data;
	const images = { ...previous?.images } as Record<ImageName, string>;

	// Each build job writes one file, named after its image, holding the digest it pushed.
	for (const name of readdirSync(digestFolder)) {
		if (!(name in IMAGES)) throw new Error(`Unknown image ${name} in ${digestFolder}.`);

		const digest = readFileSync(join(digestFolder, name), "utf8").trim();
		if (!/^sha256:[0-9a-f]{64}$/.test(digest)) throw new Error(`Bad digest for ${name}.`);

		images[name as ImageName] = `${REGISTRY}/${name}@${digest}`;
	}

	const missing = Object.keys(IMAGES).filter(name => !images[name as ImageName]);
	if (missing.length) throw new Error(`No image for ${missing.join(", ")}.`);

	return { release, commit, images };
}

/**
 * Reads a manifest file, or returns null when no path is given.
 *
 * @param path The manifest's path.
 */
function readManifest(path: string | undefined): DeployManifest | null {
	return path ? (JSON.parse(readFileSync(path, "utf8")) as DeployManifest) : null;
}

if (import.meta.main) {
	const [command, ...args] = process.argv.slice(2);

	if (command === "changed") {
		const names = changedImages(readManifest(args[0]));

		console.log(
			JSON.stringify(names.map(name => ({ image: name, dockerfile: IMAGES[name] })))
		);
	} else if (command === "manifest" && args.length >= 2) {
		const commit = Bun.spawnSync(["git", "rev-parse", "HEAD"], {
			cwd: root
		}).stdout.toString();
		const manifest = buildManifest({
			release: args[0]!,
			commit: commit.trim(),
			digestFolder: args[1]!,
			previous: readManifest(args[2])
		});

		console.log(JSON.stringify(manifest, null, "\t"));
	} else {
		console.error("Usage: bun scripts/Images.ts changed [previous.json]");
		console.error("       bun scripts/Images.ts manifest <tag> <digests> [previous.json]");
		process.exit(1);
	}
}
