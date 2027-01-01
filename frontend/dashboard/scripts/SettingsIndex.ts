/**
 * Builds the settings search's index from the settings pages: every setting row with a written
 * title, and where it is. Run it after adding or renaming a setting:
 *
 *     bun run --cwd frontend/dashboard settings-index
 *
 * A test fails while the written index is out of date.
 */
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";

const ROOT = join(import.meta.dirname, "..");
const PAGES = join(ROOT, "src", "pages");
export const INDEX_FILE = join(ROOT, "src", "lib", "SettingsIndex.ts");

/**
 * A place settings are shown: its page, its address there, and the name the search shows for it.
 */
interface Place {
	readonly page: string;
	readonly path: string;
	readonly where: string;
}

/**
 * Each file with settings, by its path under src/pages, and every place they're shown. A shared
 * file's settings show on each page that uses them.
 */
const FILES: Readonly<Record<string, readonly Place[]>> = {
	"GeneralPage.tsx": [{ page: "general", path: "", where: "General settings" }],
	"CommandsPage.tsx": [{ page: "commands", path: "", where: "Commands" }],
	"ResponsesPage.tsx": [{ page: "responses", path: "", where: "Responses" }],
	"HighlightsPage.tsx": [{ page: "highlights", path: "", where: "Highlights" }],
	"automod/Advanced.tsx": [
		{
			page: "automod",
			path: "advanced",
			where: "Advanced Auto Moderation"
		}
	],
	"automod/Ai.tsx": [{ page: "automod", path: "ai", where: "AI Auto Moderation" }],
	"automod/ai/ContentScanning.tsx": [
		{
			page: "automod",
			path: "ai/content",
			where: "AI Auto Moderation"
		}
	],
	"automod/ai/RiskAnalysis.tsx": [
		{
			page: "automod",
			path: "ai/risk",
			where: "AI Auto Moderation"
		}
	],
	"automod/JoinProtection.tsx": [
		{
			page: "automod",
			path: "join-protection",
			where: "Join Protection"
		}
	],
	"automod/AdaptiveSlowmode.tsx": [
		{
			page: "automod",
			path: "slowmode",
			where: "Adaptive Slowmode"
		}
	],
	"moderation/Punishments.tsx": [
		{
			page: "moderation",
			path: "punishments",
			where: "Punishments"
		}
	],
	"moderation/MessageReports.tsx": [
		{
			page: "moderation",
			path: "reports",
			where: "Message reports"
		}
	],
	"moderation/BanRequests.tsx": [{ page: "moderation", path: "bans", where: "Ban requests" }],
	"moderation/QuickActions.tsx": [{ page: "moderation", path: "quick", where: "Quick actions" }],
	"moderation/Lockdown.tsx": [{ page: "moderation", path: "lockdown", where: "Lockdown" }],
	"moderation/Shared.tsx": [
		{ page: "moderation", path: "reports", where: "Message reports" },
		{ page: "moderation", path: "bans", where: "Ban requests" }
	]
};

/** A setting row whose title is written out, with the description after it when that's written out too. */
const SETTING =
	/<(?:Setting|Switch|Picker|ReviewChannel)Box\s+title="([^"]+)"(?:\s+description="([^"]+)")?/g;

/**
 * One setting the search can find.
 */
export interface IndexedSetting {
	readonly title: string;
	readonly description: string;
	readonly page: string;
	readonly path: string;
	readonly where: string;
	/** Which of the settings with this title on its page it is, counting from 0. */
	readonly occurrence: number;
}

/**
 * Reads every setting row from the settings pages.
 *
 * @returns The settings, page by page in the order of FILES.
 * @throws Error If a page has settings but isn't in FILES, so a new page isn't left out quietly.
 */
export function buildSettingsIndex(): IndexedSetting[] {
	const files = readdirSync(PAGES, { recursive: true, encoding: "utf8" })
		.filter(file => file.endsWith(".tsx"))
		.map(file => file.replaceAll("\\", "/"));
	const missing = files.filter(
		file =>
			!(file in FILES) &&
			[...readFileSync(join(PAGES, file), "utf8").matchAll(SETTING)].length > 0
	);

	if (missing.length)
		throw new Error(
			`Add these settings pages to FILES in ${relative(ROOT, import.meta.filename)}: ${missing.join(", ")}`
		);

	const seen = new Map<string, number>();

	return Object.entries(FILES).flatMap(([file, places]) =>
		[...readFileSync(join(PAGES, file), "utf8").matchAll(SETTING)].flatMap(match =>
			places.map(place => {
				const key = `${place.page}/${place.path}/${match[1]}`;
				const occurrence = seen.get(key) ?? 0;

				seen.set(key, occurrence + 1);

				return { title: match[1]!, description: match[2] ?? "", ...place, occurrence };
			})
		)
	);
}

/**
 * Writes the index as a module.
 *
 * @returns The module's source.
 */
export function renderSettingsIndex(): string {
	return `// Written by scripts/SettingsIndex.ts. Run \`bun run settings-index\` instead of editing it.

/**
 * Every setting the settings search can find, and the page and address it's on.
 */
export const SETTINGS_INDEX: readonly {
	readonly title: string;
	readonly description: string;
	readonly page: string;
	readonly path: string;
	readonly where: string;
	readonly occurrence: number;
}[] = ${JSON.stringify(buildSettingsIndex(), null, "\t")};
`;
}

if (import.meta.main) writeFileSync(INDEX_FILE, renderSettingsIndex());
